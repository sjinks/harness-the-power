import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { join } from 'node:path';

export const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_METADATA_ENTRIES = 100_000;
const MAX_METADATA_DEPTH = 12;

/** A bounded user-facing diagnostic; raw Git or OS errors are never persisted. */
export class PreflightFailure extends Error {}

async function localEntry(path: string, expected: 'directory' | 'file'): Promise<boolean> {
    try {
        const entry = await lstat(path);

        return (expected === 'directory' ? entry.isDirectory() : entry.isFile()) && (await realpath(path)) === path;
    } catch {
        return false;
    }
}

export async function absent(path: string): Promise<boolean> {
    try {
        await lstat(path);

        return false;
    } catch (error) {
        return error instanceof Error && 'code' in error && error.code === 'ENOENT';
    }
}

/** Read only a bounded regular file. O_NONBLOCK prevents a race substituting
 * a FIFO from hanging the runtime while opening it on POSIX. */
export async function boundedFile(path: string, maxBytes: number): Promise<Buffer> {
    if (!(await localEntry(path, 'file'))) {
        throw new PreflightFailure('Git metadata must be a local regular file.');
    }

    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

    try {
        const stat = await handle.stat();

        if (!stat.isFile() || stat.size > maxBytes) {
            throw new PreflightFailure('Git metadata is not a bounded regular file.');
        }

        const buffer = Buffer.alloc(stat.size + 1);
        let bytesRead = 0;

        while (bytesRead < buffer.length) {
            const read = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);

            if (!read.bytesRead) {
                break;
            }

            bytesRead += read.bytesRead;
        }

        if (bytesRead !== stat.size) {
            throw new PreflightFailure('Git metadata changed during inspection. Try again.');
        }

        return buffer.subarray(0, bytesRead);
    } finally {
        await handle.close();
    }
}

/** A first-stage preflight deliberately supports an ordinary repository root,
 * not linked worktrees, external object stores or external config includes. */
export async function verifyRepository(root: string): Promise<string> {
    const gitDir = join(root, '.git');
    const config = join(gitDir, 'config');

    if (
        !(await localEntry(root, 'directory')) ||
        !(await localEntry(gitDir, 'directory')) ||
        !(await localEntry(join(gitDir, 'objects'), 'directory')) ||
        !(await absent(join(gitDir, 'commondir'))) ||
        !(await absent(join(gitDir, 'config.worktree'))) ||
        !(await localEntry(config, 'file'))
    ) {
        throw new PreflightFailure(
            'Preflight requires an ordinary Git repository root with local metadata. Linked or external repositories are not supported yet.',
        );
    }

    for (const name of ['refs', 'reftable', 'info', 'objects/info', 'objects/pack']) {
        const path = join(gitDir, name);

        if (!(await absent(path)) && !(await localEntry(path, 'directory'))) {
            throw new PreflightFailure('Preflight does not follow redirected Git metadata.');
        }
    }

    if (
        !(await absent(join(gitDir, 'objects', 'info', 'alternates'))) ||
        !(await absent(join(gitDir, 'objects', 'info', 'http-alternates')))
    ) {
        throw new PreflightFailure('Preflight does not read external Git object stores.');
    }

    for (const name of ['HEAD', 'index', 'packed-refs', 'shallow', 'info/exclude']) {
        const path = join(gitDir, name);

        if (!(await absent(path)) && !(await localEntry(path, 'file'))) {
            throw new PreflightFailure('Preflight does not follow redirected Git metadata.');
        }
    }

    const content = (await boundedFile(config, MAX_CONFIG_BYTES)).toString('utf8').replace(/^\uFEFF/u, '');

    // Git config section names are simple ASCII names. Refuse includes
    // and escaped continuations rather than resolve external metadata.
    if (/(^[ \t]*\[[ \t]*include(?:if)?(?=[\s.\]"]|$)|\\\r?\n)/imu.test(content)) {
        throw new PreflightFailure('Preflight does not read external Git configuration includes.');
    }

    return gitDir;
}

/** Reject redirected ref/object entries before handing the read-only object
 * directory to Git. This is a bounded check of local metadata, not a sandbox
 * for a concurrently mutating host process. Hard-linked regular files are safe
 * for this read-only operation because no object or ref is written. */
export async function verifyMetadataTree(gitDir: string, checkAuthorization: () => void): Promise<void> {
    let entries = 0;
    const visit = async (path: string, depth: number): Promise<void> => {
        checkAuthorization();

        if (depth > MAX_METADATA_DEPTH || !(await localEntry(path, 'directory'))) {
            throw new PreflightFailure('Preflight requires bounded, local Git metadata directories.');
        }

        const directory = await opendir(path);

        for await (const entry of directory) {
            checkAuthorization();

            if (++entries > MAX_METADATA_ENTRIES) {
                throw new PreflightFailure('Git metadata exceeds the preflight inspection limit.');
            }

            if (entry.isDirectory()) {
                await visit(join(path, entry.name), depth + 1);
            } else if (!entry.isFile()) {
                throw new PreflightFailure('Preflight does not follow redirected or special Git metadata.');
            }
        }
    };

    for (const name of ['objects', 'refs', 'reftable']) {
        const path = join(gitDir, name);

        if (!(await absent(path))) {
            await visit(path, 0);
        }
    }
}
