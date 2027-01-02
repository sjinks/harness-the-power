// This module is executed in the container as well as imported by tests.
// Keep runtime dependencies limited to Node built-ins.
import { randomUUID } from 'node:crypto';
import { type Stats, constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { posix } from 'node:path';

export const SCRATCH_ROOT = '/htp-scratch';
export const TMP_ROOT = '/tmp';
export type ScratchRoot = typeof SCRATCH_ROOT | typeof TMP_ROOT;
export const MAX_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_WIRE_BYTES = 6 * 1024 * 1024;
const MAX_ENTRIES = 2048;
const MAX_DEPTH = 32;
const TMPFS_MAGIC = 0x01021994;
const PROCFS_MAGIC = 0x9fa0;
const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
// Linux O_PATH pins an inode without opening a device/FIFO for I/O.
// Node does not expose this Linux flag in fs.constants.
const PATH_FLAGS = 0o10000000 | constants.O_NOFOLLOW;
const READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK;

const operations = ['read', 'stat', 'list', 'write', 'append', 'mkdir', 'delete', 'rmdir'] as const;
export type ScratchOperation = (typeof operations)[number];

export interface ScratchRequest {
    operation: ScratchOperation;
    path: string;
    root?: ScratchRoot;
    content?: string;
    overwrite?: boolean;
    recursive?: boolean;
    force?: boolean;
    expectedMtime?: number;
    maxDepth?: number;
    extension?: string[];
}

export type ScratchErrorCode =
    'permission' | 'missing' | 'not-directory' | 'is-directory' | 'exists' | 'stale' | 'limit' | 'unsupported' | 'io';
export const mountProblems = [
    'unsupported-platform',
    'procfs-identity',
    'root-descriptor-identity',
    'descriptor-mount-id-missing',
    'root-mount-missing',
    'root-mount-stacked',
    'root-mount-id-mismatch',
    'nested-mount',
    'root-filesystem-mount',
    'mount-record-invalid',
    'mount-propagation',
    'mount-shared-propagation',
    'mount-read-only',
    'tmpfs-identity',
    'tmpfs-options',
] as const;
type MountProblem = (typeof mountProblems)[number];
export type ScratchResponse =
    | { ok: true; data: unknown }
    | {
          ok: false;
          code: ScratchErrorCode;
          actualMtime?: number;
          reason?: MountProblem;
      };

class ScratchError extends Error {
    public constructor(
        public readonly code: ScratchErrorCode,
        public readonly actualMtime?: number,
        public readonly reason?: MountProblem,
    ) {
        super(code);
    }
}

function errno(error: unknown): unknown {
    return error instanceof Error && 'code' in error ? error.code : undefined;
}

function invalid(): never {
    throw new ScratchError('permission');
}

function components(path: string): string[] {
    if (!path) {
        return [];
    }

    const parts = path.split('/');

    if (
        Buffer.byteLength(path) > 4096 ||
        parts.length > MAX_DEPTH ||
        parts.some(
            (part) =>
                !part ||
                part === '.' ||
                part === '..' ||
                part.includes('\\') ||
                Array.from(part).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) ||
                Buffer.byteLength(part) > 255,
        )
    ) {
        invalid();
    }

    return parts;
}

function parseRequest(input: unknown): ScratchRequest {
    if (!input || typeof input !== 'object') {
        invalid();
    }

    const record: Record<string, unknown> = Object.fromEntries(Object.entries(input));
    const operation = operations.find((candidate) => candidate === record.operation);

    if (!operation || typeof record.path !== 'string') {
        invalid();
    }

    components(record.path);

    if (record.root !== undefined && record.root !== SCRATCH_ROOT && record.root !== TMP_ROOT) {
        invalid();
    }

    const boolean = (key: string): boolean | undefined => {
        const value = record[key];

        if (value === undefined) {
            return undefined;
        }

        return typeof value === 'boolean' ? value : invalid();
    };
    const integer = (key: string): number | undefined => {
        const value = record[key];

        if (value === undefined) {
            return undefined;
        }

        return typeof value === 'number' && Number.isSafeInteger(value) ? value : invalid();
    };
    const extension = record.extension;
    const content = record.content;

    if (
        extension !== undefined &&
        (!Array.isArray(extension) ||
            extension.length > 32 ||
            extension.some((entry: unknown) => typeof entry !== 'string' || entry.length > 255))
    ) {
        invalid();
    }

    if (
        (operation === 'write' || operation === 'append') &&
        (typeof content !== 'string' || content.length > Math.ceil(MAX_FILE_BYTES / 3) * 4)
    ) {
        throw new ScratchError('limit');
    }

    return {
        operation,
        path: record.path,
        root: record.root,
        content: typeof content === 'string' ? content : undefined,
        overwrite: boolean('overwrite'),
        recursive: boolean('recursive'),
        force: boolean('force'),
        expectedMtime: integer('expectedMtime'),
        maxDepth: integer('maxDepth'),
        extension: Array.isArray(extension)
            ? extension.filter((entry: unknown): entry is string => typeof entry === 'string')
            : undefined,
    };
}

function at(handle: fs.FileHandle, name = ''): string {
    const directory = `/proc/self/fd/${handle.fd}`;

    return name ? `${directory}/${name}` : directory;
}

function checkEntry(stats: Stats, device: number): void {
    if (stats.dev !== device || (!stats.isDirectory() && (!stats.isFile() || stats.nlink !== 1))) {
        invalid();
    }
}

function descriptorMountId(fdInfo: string): string | undefined {
    return /^mnt_id:\s*(\d+)$/mu.exec(fdInfo)?.[1];
}

async function readMountId(handle: fs.FileHandle): Promise<string | undefined> {
    return descriptorMountId(await fs.readFile(`/proc/self/fdinfo/${handle.fd}`, 'utf8'));
}

/** Match the opened root descriptor to the exact mount, not merely st_dev
 * (a bind mount can share a device with another mount). Return only a fixed
 * diagnostic code; never expose raw mount paths or host mount metadata. */
export function scratchMountProblem(
    mountInfo: string,
    fdInfo: string,
    rootPath: ScratchRoot,
): MountProblem | undefined {
    const mountId = descriptorMountId(fdInfo);
    const mounts = mountInfo
        .trim()
        .split('\n')
        .map((line) => line.split(' '));
    const matching = mounts.filter((fields) => fields[4] === rootPath);

    if (!mountId) {
        return 'descriptor-mount-id-missing';
    }

    if (!matching.length) {
        return 'root-mount-missing';
    }

    if (matching.length !== 1) {
        return 'root-mount-stacked';
    }

    const mount = matching[0];

    if (mount[0] !== mountId) {
        return 'root-mount-id-mismatch';
    }

    if (mounts.some((fields) => fields[4]?.startsWith(`${rootPath}/`))) {
        return 'nested-mount';
    }

    if (mounts.some((fields) => fields[4] === '/' && fields[0] === mountId)) {
        return 'root-filesystem-mount';
    }

    const options = mount[5]?.split(',') ?? [];
    const separator = mount.indexOf('-');
    const optional = mount.slice(6, separator);

    if (separator < 6) {
        return 'mount-record-invalid';
    }

    // A shared peer group can propagate in both directions. Never accept it.
    if (optional.some((field) => field.startsWith('shared:'))) {
        return 'mount-shared-propagation';
    }

    const incoming = optional.filter((field) => /^(master|propagate_from):/u.test(field));

    if (incoming.length) {
        // Docker volumes may inherit an incoming-only slave mount. The host
        // verifies that /tmp is the exact anonymous local volume; no shared
        // peer group or existing descendant/stacked mount is allowed. Every
        // opened descriptor must independently match the root mount ID, so
        // an incoming mount after this check cannot be used for I/O.
        if (
            rootPath !== TMP_ROOT ||
            incoming.filter((field) => /^master:[1-9]\d*$/u.test(field)).length !== 1 ||
            incoming.filter((field) => field.startsWith('propagate_from:')).length > 1 ||
            incoming.some((field) => !/^(master|propagate_from):[1-9]\d*$/u.test(field))
        ) {
            return 'mount-propagation';
        }
    }

    if (rootPath === TMP_ROOT) {
        return options.includes('rw') ? undefined : 'mount-read-only';
    }

    if (mount[separator + 1] !== 'tmpfs') {
        return 'tmpfs-identity';
    }

    return ['nodev', 'nosuid', 'noexec'].every((option) => options.includes(option)) ? undefined : 'tmpfs-options';
}

export function verifiedScratchMount(mountInfo: string, fdInfo: string, rootPath: ScratchRoot): boolean {
    return scratchMountProblem(mountInfo, fdInfo, rootPath) === undefined;
}

async function verifyRoot(root: fs.FileHandle, rootPath: ScratchRoot): Promise<string> {
    const fdInfoPath = `/proc/self/fdinfo/${root.fd}`;

    for (const path of ['/proc/self/fd', '/proc/self/mountinfo', fdInfoPath]) {
        if ((await fs.statfs(path)).type !== PROCFS_MAGIC) {
            throw new ScratchError('unsupported', undefined, 'procfs-identity');
        }
    }

    const stats = await root.stat();
    const anchored = await fs.stat(at(root));
    const mountInfo = await fs.readFile('/proc/self/mountinfo', 'utf8');
    const fdInfo = await fs.readFile(fdInfoPath, 'utf8');
    const mountId = descriptorMountId(fdInfo);

    if (!mountId) {
        throw new ScratchError('unsupported', undefined, 'descriptor-mount-id-missing');
    }

    if (stats.dev !== anchored.dev || stats.ino !== anchored.ino) {
        throw new ScratchError('unsupported', undefined, 'root-descriptor-identity');
    }

    const problem = scratchMountProblem(mountInfo, fdInfo, rootPath);

    if (problem) {
        throw new ScratchError('unsupported', undefined, problem);
    }

    if (rootPath === SCRATCH_ROOT && (await fs.statfs(at(root))).type !== TMPFS_MAGIC) {
        throw new ScratchError('unsupported', undefined, 'tmpfs-identity');
    }

    return mountId;
}

/** Descriptor-relative Linux operations. The root is a distinct mount point.
 * Every opened entry must match its mount ID, including after incoming mount
 * propagation. A pinned parent stays on its original mount; no symlink traversal. */
class ScratchTree {
    public constructor(
        private readonly root: fs.FileHandle,
        private readonly device: number,
        private readonly mountId: string,
    ) {}

    async #checkedStat(handle: fs.FileHandle): Promise<Stats> {
        const stats = await handle.stat();
        checkEntry(stats, this.device);

        if ((await readMountId(handle)) !== this.mountId) {
            invalid();
        }

        return stats;
    }

    public async metadata(parent: fs.FileHandle, name: string): Promise<Stats> {
        const pinned = await fs.open(at(parent, name), PATH_FLAGS);

        try {
            return await this.#checkedStat(pinned);
        } finally {
            await pinned.close();
        }
    }

    public async childDirectory(parent: fs.FileHandle, name: string, create = false): Promise<fs.FileHandle> {
        const child = at(parent, name);

        if (create) {
            try {
                await fs.mkdir(child, { mode: 0o700 });
            } catch (error) {
                if (errno(error) !== 'EEXIST') {
                    throw error;
                }
            }
        }

        const stats = await this.metadata(parent, name);

        if (!stats.isDirectory()) {
            throw new ScratchError('not-directory');
        }

        const handle = await fs.open(child, DIRECTORY_FLAGS);

        try {
            const actual = await this.#checkedStat(handle);

            if (actual.ino !== stats.ino) {
                invalid();
            }

            return handle;
        } catch (error) {
            await handle.close();

            throw error;
        }
    }

    public async directory(parts: string[], create = false): Promise<fs.FileHandle> {
        const original = await this.root.stat();
        let current = await fs.open(at(this.root), constants.O_RDONLY | constants.O_DIRECTORY);

        try {
            const duplicate = await this.#checkedStat(current);

            if (duplicate.dev !== original.dev || duplicate.ino !== original.ino) {
                invalid();
            }

            for (const name of parts) {
                const next = await this.childDirectory(current, name, create);
                await current.close();
                current = next;
            }

            return current;
        } catch (error) {
            await current.close();

            throw error;
        }
    }

    public async parent<T>(
        parts: string[],
        create: boolean,
        operation: (directory: fs.FileHandle, name: string) => Promise<T>,
    ): Promise<T> {
        if (!parts.length) {
            invalid();
        }

        const directory = await this.directory(parts.slice(0, -1), create);

        try {
            return await operation(directory, parts[parts.length - 1]);
        } finally {
            await directory.close();
        }
    }

    async #openRegularFile(parent: fs.FileHandle, name: string): Promise<fs.FileHandle> {
        const stats = await this.metadata(parent, name);

        if (!stats.isFile()) {
            throw new ScratchError('is-directory');
        }

        // A Docker volume is not necessarily mounted nodev. Pin and inspect
        // the inode before any I/O open, so a concurrent shell replacement
        // with a FIFO or device cannot be opened as a side effect of a read.
        const pinned = await fs.open(at(parent, name), PATH_FLAGS);

        try {
            const actual = await this.#checkedStat(pinned);

            if (!actual.isFile() || actual.ino !== stats.ino) {
                invalid();
            }

            const file = await fs.open(at(pinned), READ_FLAGS);

            try {
                const opened = await this.#checkedStat(file);

                if (!opened.isFile() || opened.ino !== actual.ino) {
                    invalid();
                }

                return file;
            } catch (error) {
                await file.close();

                throw error;
            }
        } finally {
            await pinned.close();
        }
    }

    public async read(parent: fs.FileHandle, name: string): Promise<Buffer> {
        const file = await this.#openRegularFile(parent, name);

        try {
            const opened = await file.stat();

            if (opened.size > MAX_FILE_BYTES) {
                throw new ScratchError('limit');
            }

            const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
            let offset = 0;

            while (offset < buffer.length) {
                const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);

                if (!bytesRead) {
                    break;
                }

                offset += bytesRead;
            }

            if (offset > MAX_FILE_BYTES) {
                throw new ScratchError('limit');
            }

            return buffer.subarray(0, offset);
        } finally {
            await file.close();
        }
    }

    public async write(parent: fs.FileHandle, name: string, content: Buffer, request: ScratchRequest): Promise<void> {
        const destination = at(parent, name);
        let existing: Stats | undefined;

        try {
            existing = await this.metadata(parent, name);
        } catch (error) {
            if (errno(error) !== 'ENOENT') {
                throw error;
            }
        }

        if (existing && !existing.isFile()) {
            throw new ScratchError('is-directory');
        }

        if (existing && request.overwrite === false) {
            throw new ScratchError('exists');
        }

        if (request.expectedMtime !== undefined && existing?.mtime.getTime() !== request.expectedMtime) {
            throw new ScratchError('stale', existing?.mtime.getTime());
        }

        const temporaryName = `.htp-write-${randomUUID()}`;
        const temporary = at(parent, temporaryName);
        const flags =
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK;
        const file = await fs.open(temporary, flags, existing ? existing.mode & 0o777 : 0o600);
        let writtenInode: number;

        try {
            try {
                const stats = await this.#checkedStat(file);

                if (!stats.isFile()) {
                    invalid();
                }

                writtenInode = stats.ino;
                await file.writeFile(content);

                if (existing) {
                    // The Docker SDK's shell wrapper sets umask 077. Restore
                    // ordinary permission bits on the open temp descriptor.
                    await file.chmod(existing.mode & 0o777);
                }
            } finally {
                await file.close();
            }

            if ((await this.metadata(parent, temporaryName)).ino !== writtenInode) {
                invalid();
            }

            // Exclusive link for creation, rename for replacement. Neither
            // follows a destination link; compare the previous version before commit.
            if (!existing) {
                await fs.link(temporary, destination);
                await fs.unlink(temporary);
            } else {
                const current = await this.metadata(parent, name);

                if (!current.isFile()) {
                    throw new ScratchError('is-directory');
                }

                if (current.ino !== existing.ino || current.mtime.getTime() !== existing.mtime.getTime()) {
                    throw new ScratchError('stale', current.mtime.getTime());
                }

                await fs.rename(temporary, destination);
            }

            if ((await this.metadata(parent, name)).ino !== writtenInode) {
                invalid();
            }
        } finally {
            await fs.unlink(temporary).catch((error: unknown) => {
                if (errno(error) !== 'ENOENT') {
                    throw error;
                }
            });
        }
    }

    public async list(parts: string[], request: ScratchRequest): Promise<unknown[]> {
        const entries: unknown[] = [];
        const maxDepth = Math.max(0, request.maxDepth ?? Infinity);
        let visited = 0;
        const walk = async (directory: fs.FileHandle, prefix: string, depth: number): Promise<void> => {
            const iterator = await fs.opendir(at(directory));

            for await (const item of iterator) {
                if (++visited > MAX_ENTRIES || parts.length + depth >= MAX_DEPTH) {
                    throw new ScratchError('limit');
                }

                components(item.name);
                const stats = await this.metadata(directory, item.name);
                const name = prefix + item.name;

                if (Buffer.byteLength([...parts, name].join('/')) > 4096) {
                    throw new ScratchError('limit');
                }

                const ext = posix.extname(item.name);

                if (
                    stats.isDirectory() ||
                    !request.extension ||
                    request.extension.includes(ext) ||
                    request.extension.includes(ext.slice(1))
                ) {
                    entries.push({
                        name,
                        type: stats.isDirectory() ? 'directory' : 'file',
                        size: stats.isFile() ? stats.size : undefined,
                    });
                }

                if (stats.isDirectory() && request.recursive && depth < maxDepth) {
                    const child = await this.childDirectory(directory, item.name);

                    try {
                        await walk(child, `${name}/`, depth + 1);
                    } finally {
                        await child.close();
                    }
                }
            }
        };
        const directory = await this.directory(parts);

        try {
            await walk(directory, '', 0);

            return entries;
        } finally {
            await directory.close();
        }
    }

    public async removeContents(directory: fs.FileHandle, budget: { remaining: number }, depth = 0): Promise<void> {
        const iterator = await fs.opendir(at(directory));

        for await (const item of iterator) {
            if (--budget.remaining < 0) {
                throw new ScratchError('limit');
            }

            components(item.name);
            const stats = await this.metadata(directory, item.name);

            if (stats.isDirectory()) {
                if (depth >= MAX_DEPTH) {
                    throw new ScratchError('limit');
                }

                const child = await this.childDirectory(directory, item.name);

                try {
                    await this.removeContents(child, budget, depth + 1);
                } finally {
                    await child.close();
                }

                await fs.rmdir(at(directory, item.name));
            } else {
                await fs.unlink(at(directory, item.name));
            }
        }
    }

    public async execute(request: ScratchRequest): Promise<unknown> {
        const parts = components(request.path);

        switch (request.operation) {
            case 'list':
                return this.list(parts, request);
            case 'stat': {
                const stats = parts.length
                    ? await this.parent(parts, false, (parent, name) => this.metadata(parent, name))
                    : await this.root.stat();

                return {
                    type: stats.isDirectory() ? 'directory' : 'file',
                    size: stats.isDirectory() ? 0 : stats.size,
                    createdAt: stats.birthtime.getTime(),
                    modifiedAt: stats.mtime.getTime(),
                };
            }
            case 'read':
                return this.parent(parts, false, async (parent, name) =>
                    (await this.read(parent, name)).toString('base64'),
                );
            case 'write':
            case 'append': {
                const content = Buffer.from(request.content ?? '', 'base64');

                if (content.length > MAX_FILE_BYTES || content.toString('base64') !== request.content) {
                    throw new ScratchError('limit');
                }

                return this.parent(parts, request.recursive !== false, async (parent, name) => {
                    let data = content;
                    let writeRequest = request;

                    if (request.operation === 'append') {
                        try {
                            const prior = await this.metadata(parent, name);
                            data = Buffer.concat([await this.read(parent, name), content]);
                            writeRequest = { ...request, expectedMtime: prior.mtime.getTime() };
                        } catch (error) {
                            if (errno(error) !== 'ENOENT') {
                                throw error;
                            }

                            writeRequest = { ...request, overwrite: false };
                        }
                    }

                    if (data.length > MAX_FILE_BYTES) {
                        throw new ScratchError('limit');
                    }

                    await this.write(parent, name, data, writeRequest);

                    return null;
                });
            }
            case 'mkdir':
                if (!parts.length) {
                    return null;
                }

                if (request.recursive) {
                    await (await this.directory(parts, true)).close();
                } else {
                    await this.parent(parts, false, (parent, name) => fs.mkdir(at(parent, name), { mode: 0o700 }));
                }

                return null;
            case 'delete':
            case 'rmdir': {
                try {
                    await this.parent(parts, false, async (parent, name) => {
                        const stats = await this.metadata(parent, name);

                        if (request.operation === 'delete') {
                            if (!stats.isFile()) {
                                throw new ScratchError('is-directory');
                            }

                            await fs.unlink(at(parent, name));
                        } else {
                            if (!stats.isDirectory()) {
                                throw new ScratchError('not-directory');
                            }

                            if (request.recursive) {
                                const directory = await this.childDirectory(parent, name);

                                try {
                                    await this.removeContents(directory, { remaining: MAX_ENTRIES });
                                } finally {
                                    await directory.close();
                                }
                            }

                            await fs.rmdir(at(parent, name));
                        }
                    });
                } catch (error) {
                    if (!request.force || errno(error) !== 'ENOENT') {
                        throw error;
                    }

                    // An ENOENT from a recursive child's removal is not proof
                    // that the requested directory was removed. Verify absence.
                    try {
                        await this.parent(parts, false, (parent, name) => this.metadata(parent, name));
                    } catch (verificationError) {
                        if (errno(verificationError) === 'ENOENT') {
                            return null;
                        }

                        throw verificationError;
                    }

                    throw new ScratchError('io');
                }

                return null;
            }
            default:
                return invalid();
        }
    }
}

/** rootPath and requireMount are dependency injection for local tests only,
 * never fields accepted by the container RPC. */
export async function runScratchRequest(
    input: unknown,
    rootPath?: string,
    requireMount = true,
): Promise<ScratchResponse> {
    let root: fs.FileHandle | undefined;

    try {
        if (process.platform !== 'linux' || Number(process.versions.node.split('.')[0]) < 22) {
            throw new ScratchError('unsupported', undefined, 'unsupported-platform');
        }

        const request = parseRequest(input);
        const rootDirectory = rootPath ?? request.root ?? SCRATCH_ROOT;
        root = await fs.open(rootDirectory, DIRECTORY_FLAGS);

        let mountId: string | undefined;

        if (requireMount) {
            if (rootDirectory !== SCRATCH_ROOT && rootDirectory !== TMP_ROOT) {
                throw new ScratchError('unsupported');
            }

            mountId = await verifyRoot(root, rootDirectory);
        } else {
            mountId = await readMountId(root);
        }

        if (!mountId) {
            throw new ScratchError('unsupported');
        }

        const result = await new ScratchTree(root, (await root.stat()).dev, mountId).execute(request);

        return { ok: true, data: result };
    } catch (error) {
        if (error instanceof ScratchError) {
            return {
                ok: false,
                code: error.code,
                actualMtime: error.actualMtime,
                ...(error.reason ? { reason: error.reason } : {}),
            };
        }

        const code = errno(error);

        if (code === 'ENOENT') {
            return { ok: false, code: 'missing' };
        }

        if (code === 'EEXIST') {
            return { ok: false, code: 'exists' };
        }

        if (code === 'ENOTDIR') {
            return { ok: false, code: 'not-directory' };
        }

        if (code === 'EISDIR') {
            return { ok: false, code: 'is-directory' };
        }

        if (code === 'ELOOP' || code === 'EACCES' || code === 'EPERM' || code === 'EXDEV') {
            return { ok: false, code: 'permission' };
        }

        return { ok: false, code: 'io' };
    } finally {
        await root?.close();
    }
}

async function main(): Promise<void> {
    let input = '';

    for await (const chunk of process.stdin.setEncoding('utf8')) {
        input += String(chunk);

        if (Buffer.byteLength(input) > MAX_WIRE_BYTES) {
            process.stdout.write(JSON.stringify({ ok: false, code: 'limit' }));

            return;
        }

        if (input.endsWith('\n')) {
            break;
        }
    }

    process.stdin.destroy();

    try {
        const output = JSON.stringify(await runScratchRequest(JSON.parse(input)));
        process.stdout.write(
            Buffer.byteLength(output) <= MAX_WIRE_BYTES ? output : JSON.stringify({ ok: false, code: 'limit' }),
        );
    } catch {
        process.stdout.write(JSON.stringify({ ok: false, code: 'io' }));
    }
}

if (process.argv[1] === '--htp-scratch-helper') {
    await main();
}
