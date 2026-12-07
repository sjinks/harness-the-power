import { constants } from 'node:fs';
import type { Dirent } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { FileContextSnapshot } from '../shared/file-context.js';
import { git } from './git.js';
import { RouteError } from './util.js';

const EXCLUDED_DIRECTORIES = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage']);
const MAX_ENTRIES = 5000;
const MAX_FILES = 100;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024;

function inside(root: string, path: string): boolean {
    return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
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
    const root = resolve(workspacePath);
    const canonicalRoot = await realpath(root);
    const selections = [...new Set(requested.map((path) => resolve(path)))].sort();
    for (const path of selections) {
        if (!inside(root, path)) {
            throw new RouteError('Context selections must be inside the current workspace.', 403);
        }
        // Reject symlink ancestors as well as a symlink selected directly.
        let current = root;
        for (const part of relative(root, path).split(sep).filter(Boolean)) {
            current = join(current, part);
            if ((await lstat(current)).isSymbolicLink()) {
                throw new RouteError(`Symlink selections are not supported: ${relative(root, path)}`, 400);
            }
        }
    }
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
    const repository = await git(root, ['rev-parse', '--is-inside-work-tree']);
    if (repository.code !== 0 && !repository.stderr.includes('not a git repository')) {
        throw new RouteError(
            'Could not determine Git ignore rules. Check that Git is installed and this workspace is accessible.',
            400,
        );
    }
    const isRepo = repository.code === 0;
    const visited = new Set<string>();
    let scanned = 0;
    const exclude = (path: string, reason: string): void => {
        snapshot.excluded.push({ path: relative(root, path) || '.', reason });
    };
    async function visit(path: string, depth: number): Promise<void> {
        if (visited.has(path)) {
            return;
        }
        visited.add(path);
        scanned += 1;
        if (scanned > MAX_ENTRIES || depth > 32) {
            throw new RouteError('Selection exceeds the scan/depth limit. Select a smaller folder.', 413);
        }
        const info = await lstat(path);
        if (info.isSymbolicLink()) {
            exclude(path, 'Symlink not followed');
            return;
        }
        const directoryParts = relative(root, path).split(sep);
        if (!info.isDirectory()) {
            directoryParts.pop();
        }
        if (directoryParts.some((part) => EXCLUDED_DIRECTORIES.has(part))) {
            exclude(path, 'Ignored/generated path');
            return;
        }
        const canonical = await realpath(path);
        if (!inside(canonicalRoot, canonical)) {
            throw new RouteError('A context path resolves outside the workspace.', 403);
        }
        if (info.isDirectory()) {
            const entries: Dirent[] = [];
            for await (const entry of await opendir(path)) {
                entries.push(entry);
                if (entries.length + scanned > MAX_ENTRIES) {
                    throw new RouteError('Selection exceeds 5,000 entries. Select a smaller folder.', 413);
                }
            }
            const ignored = new Set<string>();
            if (isRepo) {
                for (let offset = 0; offset < entries.length; offset += 100) {
                    const paths = entries.slice(offset, offset + 100).map((entry) => join(path, entry.name));
                    const result = await git(root, ['check-ignore', '-z', '--stdin'], `${paths.join('\0')}\0`);
                    if (result.code !== 0 && result.code !== 1) {
                        throw new RouteError('Could not evaluate Git ignore rules; context was not collected.', 400);
                    }
                    for (const ignoredPath of result.stdout.split('\0').filter(Boolean)) {
                        ignored.add(ignoredPath);
                    }
                }
            }
            for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
                const child = join(path, entry.name);
                if (ignored.has(child) || (entry.isDirectory() && EXCLUDED_DIRECTORIES.has(entry.name))) {
                    scanned += 1;
                    if (scanned > MAX_ENTRIES) {
                        throw new RouteError('Selection exceeds 5,000 entries. Select a smaller folder.', 413);
                    }
                    exclude(child, 'Ignored/generated path (directory contents not scanned)');
                } else {
                    await visit(child, depth + 1);
                }
            }
            return;
        }
        if (!info.isFile()) {
            exclude(path, 'Not a regular file');
            return;
        }
        if (
            info.size > MAX_FILE_BYTES ||
            snapshot.bytes + info.size > MAX_TOTAL_BYTES ||
            snapshot.files.length >= MAX_FILES
        ) {
            throw new RouteError(
                'Context exceeds 100 files, 256 KiB per file or 1 MiB total. Remove selections or choose smaller files.',
                413,
            );
        }
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        let bytes: Buffer;
        try {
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
            bytes = buffer.subarray(0, offset);
        } finally {
            await file.close();
        }
        if (bytes.length > MAX_FILE_BYTES || snapshot.bytes + bytes.length > MAX_TOTAL_BYTES) {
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
        snapshot.files.push({ path: relative(root, path), content, bytes: bytes.length });
        snapshot.bytes += bytes.length;
    }
    for (const path of topLevelSelections) {
        if (isRepo) {
            const result = await git(root, ['check-ignore', '-q', '--', path]);
            if (result.code === 0) {
                exclude(path, 'Git-ignored path');
                continue;
            }
            if (result.code !== 1) {
                throw new RouteError('Could not evaluate Git ignore rules.', 400);
            }
        }
        await visit(path, 0);
    }
    if (!snapshot.files.length) {
        throw new RouteError(
            'No supported text files were included. Check ignore rules, symlinks and file encodings.',
            400,
        );
    }
    return snapshot;
}
