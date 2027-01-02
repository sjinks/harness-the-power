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
import {
    MAX_FILE_BYTES,
    MAX_WIRE_BYTES,
    SCRATCH_ROOT,
    type ScratchRequest,
    type ScratchRoot,
    TMP_ROOT,
    mountProblems,
} from './helper.js';

const helperSource = readFileSync(new URL('./helper.js', import.meta.url), 'utf8');
const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
const helperCommand = `node --input-type=module -e ${quote(helperSource)} -- --htp-scratch-helper`;
const TIMEOUT_MS = 15_000;
const INSPECT_TIMEOUT_MS = 5_000;

// All native RPCs for one sandbox share the same queue, even if another
// adapter is constructed. Shell commands are independent of this queue.
const pending = new WeakMap<DockerSandbox, Promise<void>>();
const uncertain = new WeakSet<DockerSandbox>();

function scratchRoot(path: string): ScratchRoot | undefined {
    return ([SCRATCH_ROOT, TMP_ROOT] as const).find((root) => path === root || path.startsWith(`${root}/`));
}

export function isDockerScratchPath(path: string): boolean {
    return path.startsWith('/') && !!(scratchRoot(path) ?? scratchRoot(posix.normalize(path)));
}

interface ContainerInspector {
    inspect(options: { abortSignal: AbortSignal }): Promise<unknown>;
}

function isContainerInspector(container: unknown): container is ContainerInspector {
    return (
        !!container &&
        typeof container === 'object' &&
        'inspect' in container &&
        typeof container.inspect === 'function'
    );
}

const inspectionTimedOut = Symbol('Docker scratch inspection timed out');

async function inspectContainer(sandbox: DockerSandbox): Promise<unknown> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
        // The SDK exposes container publicly, but its dockerode type is not
        // available in the consumer's dependency graph. Validate the method.
        const container: unknown = sandbox.container;

        if (!isContainerInspector(container)) {
            return undefined;
        }

        const deadline = new Promise<symbol>((resolve) => {
            timer = setTimeout(() => {
                // Resolve the queue deadline even if a client ignores cancellation.
                resolve(inspectionTimedOut);
                controller.abort();
            }, INSPECT_TIMEOUT_MS);
        });

        // dockerode 4.0.12 Container.inspect forwards abortSignal to modem.dial.
        return await Promise.race([container.inspect({ abortSignal: controller.signal }), deadline]);
    } catch {
        return undefined;
    } finally {
        clearTimeout(timer);
    }
}

const inspectSchema = z.object({
    HostConfig: z.object({
        Privileged: z.literal(false),
        CapDrop: z.array(z.string()),
        CapAdd: z.array(z.string()).nullish(),
        SecurityOpt: z.array(z.string()),
        Mounts: z.array(
            z.object({
                Type: z.string(),
                Target: z.string(),
                Source: z.string().optional(),
                ReadOnly: z.boolean().optional(),
                VolumeOptions: z
                    .object({
                        NoCopy: z.boolean().optional(),
                        Subpath: z.string().optional(),
                        DriverConfig: z.unknown().optional(),
                    })
                    .nullish(),
            }),
        ),
    }),
    Mounts: z.array(
        z.object({
            Type: z.string(),
            Destination: z.string(),
            Driver: z.string().optional(),
            Name: z.string().optional(),
            RW: z.boolean().optional(),
        }),
    ),
});

/** Verify the actual Docker-managed, anonymous local volume before invoking
 * the container helper. Never trust profile intent alone or a host bind. */
export function hasPrivateTmpVolume(inspect: unknown): boolean {
    const result = inspectSchema.safeParse(inspect);

    if (!result.success) {
        return false;
    }

    const { HostConfig, Mounts } = result.data;
    const overlap = (path: string, root: string) =>
        path === root || path.startsWith(`${root}/`) || root.startsWith(`${path}/`) || path === '/';
    const configured = HostConfig.Mounts.filter(({ Target }) => overlap(Target, TMP_ROOT));
    const actual = Mounts.filter(({ Destination }) => overlap(Destination, TMP_ROOT));
    const spec = configured[0];
    const mount = actual[0];

    return (
        HostConfig.CapDrop.some((capability) => capability === 'SYS_ADMIN' || capability === 'CAP_SYS_ADMIN') &&
        !HostConfig.CapAdd?.length &&
        HostConfig.SecurityOpt.filter((option) => option.startsWith('no-new-privileges')).length === 1 &&
        HostConfig.SecurityOpt.includes('no-new-privileges:true') &&
        !Mounts.some(({ Destination }) => overlap(Destination, '/proc')) &&
        configured.length === 1 &&
        actual.length === 1 &&
        spec.Type === 'volume' &&
        spec.Target === TMP_ROOT &&
        !spec.Source &&
        !spec.ReadOnly &&
        !spec.VolumeOptions?.NoCopy &&
        !spec.VolumeOptions?.Subpath &&
        !spec.VolumeOptions?.DriverConfig &&
        mount.Type === 'volume' &&
        mount.Destination === TMP_ROOT &&
        mount.Driver === 'local' &&
        mount.RW === true &&
        !!mount.Name
    );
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
        reason: z.enum(mountProblems).optional(),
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
        private readonly privateTmpProvisioned = false,
    ) {}

    public modelPath(path: string): string {
        const canonical = path.endsWith('/') ? path.slice(0, -1) : path;
        const root = scratchRoot(canonical);

        if (!root || (canonical !== root && !relativePath(canonical.slice(root.length + 1)))) {
            throw new PermissionError(
                path,
                'access (use a canonical path inside Docker scratch, without relative segments)',
            );
        }

        if (root === TMP_ROOT && !this.privateTmpProvisioned) {
            throw new PermissionError(path, 'access (Docker /tmp requires the Private /tmp volume profile option)');
        }

        if (root === SCRATCH_ROOT && !this.provisioned) {
            throw new PermissionError(
                path,
                'access (Docker scratch unavailable because the profile uses a reserved mount)',
            );
        }

        if (this.#revoked || !this.enabled()) {
            throw new PermissionError(path, 'access (enable temporary directory access for Docker scratch)');
        }

        return canonical;
    }

    async #call(path: string, input: Omit<ScratchRequest, 'path' | 'root'>): Promise<unknown> {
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

    async #request(path: string, input: Omit<ScratchRequest, 'path' | 'root'>): Promise<unknown> {
        const canonical = this.modelPath(path);

        if (uncertain.has(this.sandbox)) {
            throw new Error(
                'Docker scratch process termination could not be verified. Recreate the sandbox before using scratch again.',
            );
        }

        const root = scratchRoot(canonical);

        if (!root) {
            throw new PermissionError(path, 'access (invalid Docker scratch path)');
        }

        const request: ScratchRequest = {
            ...input,
            root,
            path: canonical === root ? '' : canonical.slice(root.length + 1),
        };
        const payload = `${JSON.stringify(request)}\n`;

        if (Buffer.byteLength(payload) > MAX_WIRE_BYTES) {
            throw new Error('Docker scratch request is too large.');
        }

        await this.sandbox.ensureRunning();
        this.modelPath(path);

        if (root === TMP_ROOT) {
            const inspect = await inspectContainer(this.sandbox);

            if (inspect === inspectionTimedOut) {
                throw new PermissionError(path, 'access (Docker /tmp volume inspection timed out)');
            }

            if (!hasPrivateTmpVolume(inspect)) {
                throw new PermissionError(path, 'access (could not verify the private Docker /tmp volume)');
            }

            this.modelPath(path);
        }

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
                throw new Error(
                    `Docker scratch requires Linux, Node 22+, and a verified private scratch mount${
                        response.reason ? ` (${response.reason}).` : '.'
                    }`,
                );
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
