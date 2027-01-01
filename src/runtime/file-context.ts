import { constants } from 'node:fs';
import type { Dirent } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { FILE_CONTEXT_LIMITS, type FileContextSnapshot } from '../shared/file-context.js';
import { git } from './git.js';
import { RouteError } from './util.js';

const EXCLUDED_DIRECTORIES = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage']);
const MAX_ENTRIES = 5000;
const { files: MAX_FILES, fileBytes: MAX_FILE_BYTES, totalBytes: MAX_TOTAL_BYTES } = FILE_CONTEXT_LIMITS;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function inside(root: string, path: string): boolean {
    return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

function descriptorPath(file: FileHandle): string {
    return `/proc/self/fd/${file.fd}`;
}

/** Collect asynchronously with hard limits; never return a silently truncated selection. */
export async function collectFileContext(workspacePath: string, requested: unknown): Promise<FileContextSnapshot> {
    if (
        !Array.isArray(requested) ||
        requested.length === 0 ||
        requested.length > MAX_FILES ||
        !requested.every((path): path is string => typeof path === 'string' && isAbsolute(path))
    ) {
        throw new RouteError('Select between 1 and 100 workspace files or folders.', 400);
    }

    if (process.platform !== 'linux') {
        throw new RouteError('Secure file-context collection currently requires Linux with /proc mounted.', 400);
    }

    const root = resolve(workspacePath);
    const selections = [...new Set(requested.map((path) => resolve(path)))].sort(
        (a, b) => Number(a > b) - Number(a < b),
    );

    for (const path of selections) {
        if (!inside(root, path)) {
            throw new RouteError('Context selections must be inside the current workspace.', 403);
        }
    }

    async function collect(anchor: FileHandle): Promise<FileContextSnapshot> {
        const topLevelSelections = selections.filter(
            (path) => !selections.some((parent) => parent !== path && inside(parent, path)),
        );
        const snapshot: FileContextSnapshot = {
            workspacePath: root,
            capturedAt: new Date().toISOString(),
            selections: topLevelSelections.map((path) => relative(root, path) || '.'),
            files: [],
            excluded: [],
            bytes: 0,
        };
        // The child process cannot use /proc/self/fd: its descriptor table is different.
        const gitRoot = `/proc/${process.pid}/fd/${anchor.fd}`;
        const repository = await git(gitRoot, ['rev-parse', '--is-inside-work-tree']);

        if (repository.code !== 0 && !repository.stderr.includes('not a git repository')) {
            throw new RouteError(
                'Could not determine Git ignore rules. Check that Git is installed and this workspace is accessible.',
                400,
            );
        }

        const isRepo = repository.code === 0 && repository.stdout.trim() === 'true';
        const visited = new Set<string>();
        let scanned = 0;
        const exclude = (path: string, reason: string): void => {
            snapshot.excluded.push({ path: relative(root, path) || '.', reason });
        };

        // undefined denotes the workspace root; null denotes an excluded special file.
        async function openSelection(path: string): Promise<FileHandle | null | undefined> {
            const parts = relative(root, path).split(sep).filter(Boolean);
            let parent = anchor;
            let owned = false;

            try {
                for (const [index, part] of parts.entries()) {
                    const child = join(descriptorPath(parent), part);
                    const info = await lstat(child);

                    if (info.isSymbolicLink()) {
                        throw new RouteError(`Symlink selections are not supported: ${relative(root, path)}`, 400);
                    }

                    if (!info.isDirectory() && !info.isFile()) {
                        exclude(path, 'Not a regular file');

                        if (owned) {
                            owned = false;
                            await parent.close();
                        }

                        return null;
                    }

                    const directoryFlag = index < parts.length - 1 ? constants.O_DIRECTORY : 0;
                    const next = await open(child, READ_FLAGS | directoryFlag);

                    try {
                        if (owned) {
                            await parent.close();
                        }
                    } catch (error) {
                        await next.close();

                        throw error;
                    }

                    parent = next;
                    owned = true;
                }

                return owned ? parent : undefined;
            } catch (error) {
                if (owned) {
                    await parent.close();
                }

                throw error;
            }
        }

        async function visit(path: string, depth: number, file: FileHandle): Promise<void> {
            if (visited.has(path)) {
                return;
            }

            visited.add(path);
            scanned += 1;

            if (scanned > MAX_ENTRIES || depth > 32) {
                throw new RouteError('Selection exceeds the scan/depth limit. Select a smaller folder.', 413);
            }

            const info = await file.stat();
            const directoryParts = relative(root, path).split(sep);

            if (!info.isDirectory()) {
                directoryParts.pop();
            }

            if (directoryParts.some((part) => EXCLUDED_DIRECTORIES.has(part))) {
                exclude(path, 'Ignored/generated path');

                return;
            }

            if (info.isDirectory()) {
                const entries: Dirent[] = [];

                for await (const entry of await opendir(descriptorPath(file))) {
                    entries.push(entry);

                    if (entries.length + scanned > MAX_ENTRIES) {
                        throw new RouteError('Selection exceeds 5,000 entries. Select a smaller folder.', 413);
                    }
                }

                const ignored = new Set<string>();

                if (isRepo) {
                    for (let offset = 0; offset < entries.length; offset += 100) {
                        const paths = entries
                            .slice(offset, offset + 100)
                            .map((entry) => relative(root, join(path, entry.name)));
                        const result = await git(gitRoot, ['check-ignore', '-z', '--stdin'], `${paths.join('\0')}\0`);

                        if (result.code !== 0 && result.code !== 1) {
                            throw new RouteError(
                                'Could not evaluate Git ignore rules; context was not collected.',
                                400,
                            );
                        }

                        for (const ignoredPath of result.stdout.split('\0').filter(Boolean)) {
                            ignored.add(ignoredPath);
                        }
                    }
                }

                for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
                    const child = join(path, entry.name);

                    if (
                        ignored.has(relative(root, child)) ||
                        (entry.isDirectory() && EXCLUDED_DIRECTORIES.has(entry.name))
                    ) {
                        scanned += 1;

                        if (scanned > MAX_ENTRIES) {
                            throw new RouteError('Selection exceeds 5,000 entries. Select a smaller folder.', 413);
                        }

                        exclude(child, 'Ignored/generated path (directory contents not scanned)');
                        continue;
                    }

                    const childPath = join(descriptorPath(file), entry.name);
                    const childInfo = await lstat(childPath);

                    if (childInfo.isSymbolicLink() || (!childInfo.isDirectory() && !childInfo.isFile())) {
                        scanned += 1;

                        if (scanned > MAX_ENTRIES) {
                            throw new RouteError('Selection exceeds 5,000 entries. Select a smaller folder.', 413);
                        }

                        exclude(child, childInfo.isSymbolicLink() ? 'Symlink not followed' : 'Not a regular file');
                        continue;
                    }

                    const childFile = await open(childPath, READ_FLAGS);

                    try {
                        await visit(child, depth + 1, childFile);
                    } finally {
                        await childFile.close();
                    }
                }

                return;
            }

            if (!info.isFile()) {
                exclude(path, 'Not a regular file');

                return;
            }

            if (info.size > MAX_FILE_BYTES) {
                throw new RouteError('Context exceeds 256 KiB per file. Select smaller files.', 413);
            }

            // Bounded even if a file grows while it is being read.
            const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
            let offset = 0;

            while (offset < buffer.length) {
                const read = await file.read(buffer, offset, buffer.length - offset, offset);

                if (read.bytesRead === 0) {
                    break;
                }

                offset += read.bytesRead;
            }

            const bytes = buffer.subarray(0, offset);

            if (bytes.length > MAX_FILE_BYTES) {
                throw new RouteError('A file grew beyond the context size limit. Select smaller files.', 413);
            }

            let content: string;

            try {
                content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
            } catch {
                exclude(path, 'Invalid UTF-8 / unsupported encoding');

                return;
            }

            if (content.includes('\0')) {
                exclude(path, 'Binary content');

                return;
            }

            if (snapshot.files.length >= MAX_FILES || snapshot.bytes + bytes.length > MAX_TOTAL_BYTES) {
                throw new RouteError(
                    'Context exceeds 100 files or 1 MiB total. Remove selections or choose smaller files.',
                    413,
                );
            }

            snapshot.files.push({ path: relative(root, path), content, bytes: bytes.length });
            snapshot.bytes += bytes.length;
        }

        for (const path of topLevelSelections) {
            if (isRepo) {
                const result = await git(gitRoot, ['check-ignore', '-q', '--', relative(root, path) || '.']);

                if (result.code === 0) {
                    exclude(path, 'Git-ignored path');
                    continue;
                }

                if (result.code !== 1) {
                    throw new RouteError('Could not evaluate Git ignore rules.', 400);
                }
            }

            const selected = await openSelection(path);

            if (selected === null) {
                continue;
            }

            try {
                await visit(path, 0, selected ?? anchor);
            } finally {
                await selected?.close();
            }
        }

        if (!snapshot.files.length) {
            throw new RouteError(
                'No supported text files were included. Check ignore rules, symlinks and file encodings.',
                400,
            );
        }

        return snapshot;
    }

    const rootDirectory = await open(root, READ_FLAGS | constants.O_DIRECTORY);

    try {
        // All descendant lookups use a retained directory descriptor, never the original ancestor path.
        // The configured root's ancestors and the mount namespace are trusted by the application.
        try {
            await lstat(descriptorPath(rootDirectory));
        } catch {
            throw new RouteError(
                'Secure file-context collection requires an accessible /proc descriptor filesystem.',
                400,
            );
        }

        return await collect(rootDirectory);
    } finally {
        await rootDirectory.close();
    }
}
