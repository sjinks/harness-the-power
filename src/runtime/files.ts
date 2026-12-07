import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FileContent, FileEntryInfo } from '../shared/protocol.js';
import { renameNoReplace } from './rename-no-replace.js';
import { RouteError } from './util.js';

const MAX_TEXT_BYTES = 3 * 1024 * 1024;
const HIDDEN_ENTRIES = new Set(['.git', 'node_modules']);

function sizeOf(file: string, followSymlinks: boolean): number {
    try {
        return (followSymlinks ? statSync(file) : lstatSync(file)).size;
    } catch {
        return 0;
    }
}

/** True when the file holds text rather than binary data. */
export function isTextFile(file: string): boolean {
    const handle = readFileSync(file);
    const sample = handle.subarray(0, Math.min(handle.length, 8192));
    return !sample.includes(0);
}

/** One directory level for the Files panel: folders first, ignoring VCS internals and installed dependencies. */
export function listDirectory(directory: string, followSymlinks = true): FileEntryInfo[] {
    const entries: FileEntryInfo[] = [];
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (HIDDEN_ENTRIES.has(entry.name)) {
            continue;
        }
        const isDirectory =
            entry.isDirectory() ||
            (followSymlinks && entry.isSymbolicLink() && statSync(join(directory, entry.name)).isDirectory());
        entries.push({
            path: entry.name,
            name: entry.name,
            type: isDirectory ? 'directory' : 'file',
            ...(!followSymlinks && entry.isSymbolicLink() ? { symlink: true } : {}),
            size:
                isDirectory || (!followSymlinks && entry.isSymbolicLink())
                    ? undefined
                    : sizeOf(join(directory, entry.name), followSymlinks),
        });
    }
    return entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1));
}

export function readFileContent(file: string): FileContent {
    const raw = readFileSync(file);
    const text = isTextFile(file);
    const size = raw.length;
    const limit = text ? Math.min(size, MAX_TEXT_BYTES) : size;
    const data = raw.subarray(0, limit);
    return {
        path: file,
        content: text ? data.toString('utf8') : data.toString('base64'),
        encoding: text ? 'utf8' : 'base64',
        truncated: size > limit,
        size,
    };
}

export function writeFileContent(file: string, content: string, encoding: 'utf8' | 'base64'): void {
    mkdirSync(dirname(file), { recursive: true });
    const temporary = `${file}.htp-${process.pid}.tmp`;
    writeFileSync(temporary, encoding === 'base64' ? Buffer.from(content, 'base64') : content, { mode: 0o644 });
    renameSync(temporary, file);
}

function requireMutationPlatform(): void {
    if (process.platform !== 'linux') {
        throw new RouteError('File creation, renaming and deletion are supported only on Linux.', 501);
    }
}

function requireAbsent(file: string): void {
    if (lstatSync(file, { throwIfNoEntry: false })) {
        throw new RouteError('An entry already exists at this path. Choose another name.', 409);
    }
}

/** Trusted-user Explorer operations intentionally follow directory symlinks; see docs/file-explorer.md. */
export function createEntry(file: string, type: 'file' | 'directory', content = ''): void {
    requireMutationPlatform();
    requireAbsent(file);
    mkdirSync(dirname(file), { recursive: true });
    if (type === 'directory') {
        mkdirSync(file);
        return;
    }
    writeFileSync(file, content, { flag: 'wx' });
}

export function deleteEntry(file: string): void {
    requireMutationPlatform();
    rmSync(file, { recursive: true, force: true });
}

export function renameEntry(from: string, to: string): void {
    requireMutationPlatform();
    if (from === to) {
        return;
    }
    requireAbsent(to);
    mkdirSync(dirname(to), { recursive: true });
    renameNoReplace(from, to);
}
