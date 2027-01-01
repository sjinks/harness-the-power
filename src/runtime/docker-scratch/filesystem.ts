import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import type { DockerSandbox } from '@mastra/docker';
import {
    DirectoryNotFoundError,
    type FileContent,
    type FileEntry,
    FileExistsError,
    FileNotFoundError,
    type FileStat,
    IsDirectoryError,
    type ListOptions,
    NotDirectoryError,
    PermissionError,
    type ReadOptions,
    type RemoveOptions,
    StaleFileError,
    type WriteOptions,
} from '@mastra/core/workspace';
import { z } from 'zod';
import { MAX_FILE_BYTES, MAX_WIRE_BYTES, SCRATCH_ROOT, type ScratchRequest } from './helper.js';

const helperSource = readFileSync(new URL('./helper.js', import.meta.url), 'utf8');
const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
const helperCommand = `node --input-type=module -e ${quote(helperSource)} -- --htp-scratch-helper`;
const TIMEOUT_MS = 15_000;

// All native RPCs for one sandbox share the same queue, even if another
// adapter is constructed. Shell commands are independent of this queue.
const pending = new WeakMap<DockerSandbox, Promise<void>>();
const uncertain = new WeakSet<DockerSandbox>();

export function isDockerScratchPath(path: string): boolean {
    if (!path.startsWith('/')) {
        return false;
    }

    const within = (candidate: string) => candidate === SCRATCH_ROOT || candidate.startsWith(`${SCRATCH_ROOT}/`);

    return within(path) || within(posix.normalize(path));
}

const relativePath = (name: string): boolean =>
    name.length > 0 &&
    Buffer.byteLength(name) <= 4096 &&
    !name.includes('\\') &&
    name
        .split('/')
        .every(
            (part) =>
                part !== '' &&
                part !== '.' &&
                part !== '..' &&
                Buffer.byteLength(part) <= 255 &&
                !Array.from(part).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127),
        );

function validated<T>(schema: z.ZodType<T>, value: unknown): T {
    const result = schema.safeParse(value);

    if (!result.success) {
        throw new Error('Docker scratch helper returned an invalid response.');
    }

    return result.data;
}

const responseSchema = z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), data: z.unknown() }),
    z.object({
        ok: z.literal(false),
        code: z.enum([
            'permission',
            'missing',
            'not-directory',
            'is-directory',
            'exists',
            'stale',
            'limit',
            'unsupported',
            'io',
        ]),
        actualMtime: z.number().int().optional(),
    }),
]);
const metadataSchema = z.object({
    type: z.enum(['file', 'directory']),
    size: z.number().int().nonnegative(),
    createdAt: z.number().int(),
    modifiedAt: z.number().int(),
});
const listSchema = z
    .array(
        z.object({
            name: z.string().refine(relativePath),
            type: z.enum(['file', 'directory']),
            size: z.number().int().nonnegative().optional(),
        }),
    )
    .max(2048);

function asContent(content: FileContent): string {
    const buffer = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);

    if (buffer.length > MAX_FILE_BYTES) {
        throw new Error('Docker scratch files are limited to 4 MiB per operation.');
    }

    return buffer.toString('base64');
}

/** A container-owned scratch view for one exact Docker sandbox. No host paths,
 * Docker archive extraction, or shell interpolation of request data. */
export class DockerScratchFilesystem {
    #revoked = false;

    public revoke(): void {
        this.#revoked = true;
    }

    public constructor(
        private readonly sandbox: DockerSandbox,
        private readonly provisioned: boolean,
        private readonly enabled: () => boolean,
    ) {}

    public modelPath(path: string): string {
        if (this.#revoked || !this.enabled()) {
            throw new PermissionError(path, 'access (enable temporary directory access for Docker scratch)');
        }

        if (!this.provisioned) {
            throw new PermissionError(
                path,
                'access (Docker scratch unavailable because the profile uses a reserved mount)',
            );
        }

        const canonical = path.endsWith('/') ? path.slice(0, -1) : path;

        if (
            !isDockerScratchPath(canonical) ||
            (!canonical.startsWith(`${SCRATCH_ROOT}/`) && canonical !== SCRATCH_ROOT) ||
            (canonical !== SCRATCH_ROOT && !relativePath(canonical.slice(SCRATCH_ROOT.length + 1)))
        ) {
            throw new PermissionError(
                path,
                'access (use a canonical path inside Docker scratch, without relative segments)',
            );
        }

        return canonical;
    }

    async #call(path: string, input: Omit<ScratchRequest, 'path'>): Promise<unknown> {
        this.modelPath(path);

        const previous = pending.get(this.sandbox) ?? Promise.resolve();
        const result = previous.then(() => this.#request(path, input));
        const completion = result.then(
            () => undefined,
            () => undefined,
        );

        pending.set(this.sandbox, completion);

        try {
            return await result;
        } finally {
            if (pending.get(this.sandbox) === completion) {
                pending.delete(this.sandbox);
            }
        }
    }

    async #request(path: string, input: Omit<ScratchRequest, 'path'>): Promise<unknown> {
        const canonical = this.modelPath(path);

        if (uncertain.has(this.sandbox)) {
            throw new Error(
                'Docker scratch process termination could not be verified. Recreate the sandbox before using scratch again.',
            );
        }

        const request: ScratchRequest = {
            ...input,
            path: canonical === SCRATCH_ROOT ? '' : canonical.slice(SCRATCH_ROOT.length + 1),
        };
        const payload = `${JSON.stringify(request)}\n`;

        if (Buffer.byteLength(payload) > MAX_WIRE_BYTES) {
            throw new Error('Docker scratch request is too large.');
        }

        await this.sandbox.ensureRunning();
        this.modelPath(path);

        const handle = await this.sandbox.processes.spawn(helperCommand, {
            cwd: '/',
            stdinMode: 'pipe',
            timeout: TIMEOUT_MS,
            maxRetainedBytes: MAX_WIRE_BYTES,
            env: { NODE_OPTIONS: '', NODE_PATH: '', LD_PRELOAD: '', LD_LIBRARY_PATH: '' },
        });

        let raw: unknown;
        let timer: ReturnType<typeof setTimeout> | undefined;

        try {
            const deadline = new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                    // A concurrent SDK timeout may settle the handle without
                    // confirming that the helper process actually stopped.
                    uncertain.add(this.sandbox);
                    reject(new Error('Docker scratch operation timed out; a failed mutation may be incomplete.'));
                }, TIMEOUT_MS);
            });
            const result = await Promise.race([
                (async () => {
                    this.modelPath(path);
                    await handle.sendStdin(payload);

                    return handle.wait();
                })(),
                deadline,
            ]);

            if (result.timedOut || result.killed) {
                // The Docker SDK can report 137/killed after force-closing
                // its stream even when its termination helper failed.
                uncertain.add(this.sandbox);

                throw new Error(
                    'Docker scratch process termination could not be verified. Recreate the sandbox before using scratch again.',
                );
            }

            if (!result.success || Buffer.byteLength(result.stdout) > MAX_WIRE_BYTES) {
                throw new Error(
                    'Docker scratch operation failed or timed out; Node 22+ in the sandbox is required. A failed mutation may be incomplete.',
                );
            }

            try {
                raw = JSON.parse(result.stdout);
            } catch {
                throw new Error('Docker scratch helper returned an invalid response.');
            }

            this.modelPath(path);
        } finally {
            clearTimeout(timer);

            if (handle.exitCode === undefined) {
                const killed = await handle.kill().catch(() => false);

                if (!killed) {
                    uncertain.add(this.sandbox);
                }
            }

            this.sandbox.processes.release(handle.pid);
        }

        const response = validated(responseSchema, raw);

        if (response.ok) {
            return response.data;
        }

        switch (response.code) {
            case 'missing':
                if (input.operation === 'list' || input.operation === 'rmdir') {
                    throw new DirectoryNotFoundError(path);
                }

                throw new FileNotFoundError(path);
            case 'not-directory':
                throw new NotDirectoryError(path);
            case 'is-directory':
                throw new IsDirectoryError(path);
            case 'exists':
                throw new FileExistsError(path);
            case 'stale':
                if (input.expectedMtime !== undefined && response.actualMtime !== undefined) {
                    throw new StaleFileError(path, new Date(input.expectedMtime), new Date(response.actualMtime));
                }

                throw new Error('Docker scratch file changed or disappeared before the write completed.');
            case 'permission':
                throw new PermissionError(
                    path,
                    'access (only ordinary files and directories contained in the private Docker scratch mount are supported; no symlinks, hardlinks or special files)',
                );
            case 'limit':
                throw new Error('Docker scratch operation exceeded the file, path or directory traversal limit.');
            case 'unsupported':
                throw new Error('Docker scratch requires Linux, Node 22+, and a verified private tmpfs mount.');
            case 'io':
                throw new Error(
                    'Docker scratch operation failed inside the sandbox; a failed mutation may be incomplete.',
                );
            default:
                throw new Error('Docker scratch helper returned an invalid response.');
        }
    }

    public async readFile(path: string, options?: ReadOptions): Promise<string | Buffer> {
        const encoded = validated(
            z.string().max(Math.ceil(MAX_FILE_BYTES / 3) * 4),
            await this.#call(path, { operation: 'read' }),
        );
        const buffer = Buffer.from(encoded, 'base64');

        if (buffer.length > MAX_FILE_BYTES || buffer.toString('base64') !== encoded) {
            throw new Error('Docker scratch helper returned invalid file contents.');
        }

        return options?.encoding ? buffer.toString(options.encoding) : buffer;
    }

    public async stat(path: string): Promise<FileStat> {
        const data = validated(metadataSchema, await this.#call(path, { operation: 'stat' }));
        const createdAt = new Date(data.createdAt);
        const modifiedAt = new Date(data.modifiedAt);
        const canonical = this.modelPath(path);

        if (!Number.isFinite(createdAt.getTime()) || !Number.isFinite(modifiedAt.getTime())) {
            throw new Error('Docker scratch helper returned invalid file metadata.');
        }

        return {
            name: posix.basename(canonical),
            path: canonical,
            type: data.type,
            size: data.size,
            createdAt,
            modifiedAt,
        };
    }

    public async exists(path: string): Promise<boolean> {
        try {
            await this.stat(path);

            return true;
        } catch (error) {
            if (error instanceof FileNotFoundError || error instanceof DirectoryNotFoundError) {
                return false;
            }

            throw error;
        }
    }

    public async readdir(path: string, options?: ListOptions): Promise<FileEntry[]> {
        const data = await this.#call(path, {
            operation: 'list',
            recursive: options?.recursive,
            maxDepth: options?.maxDepth,
            extension: typeof options?.extension === 'string' ? [options.extension] : options?.extension,
        });

        return validated(listSchema, data);
    }

    public async realpath(path: string): Promise<string> {
        await this.stat(path);

        return this.modelPath(path);
    }

    public async writeFile(path: string, content: FileContent, options?: WriteOptions): Promise<void> {
        validated(
            z.null(),
            await this.#call(path, {
                operation: 'write',
                content: asContent(content),
                overwrite: options?.overwrite,
                recursive: options?.recursive,
                expectedMtime: options?.expectedMtime?.getTime(),
            }),
        );
    }

    public async appendFile(path: string, content: FileContent): Promise<void> {
        validated(z.null(), await this.#call(path, { operation: 'append', content: asContent(content) }));
    }

    public async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
        validated(z.null(), await this.#call(path, { operation: 'mkdir', recursive: options?.recursive }));
    }

    public async deleteFile(path: string, options?: RemoveOptions): Promise<void> {
        validated(z.null(), await this.#call(path, { operation: 'delete', force: options?.force }));
    }

    public async rmdir(path: string, options?: RemoveOptions): Promise<void> {
        validated(
            z.null(),
            await this.#call(path, { operation: 'rmdir', force: options?.force, recursive: options?.recursive }),
        );
    }
}
