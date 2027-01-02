import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { devNull } from 'node:os';
import { join } from 'node:path';
import type { WorkflowArtifact } from '../../shared/workflows.js';

const COMMAND_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_CONFIG_BYTES = 1024 * 1024;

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

async function absent(path: string): Promise<boolean> {
    try {
        await lstat(path);

        return false;
    } catch (error) {
        return error instanceof Error && 'code' in error && error.code === 'ENOENT';
    }
}

/** A first-stage preflight deliberately supports an ordinary repository root,
 * not linked worktrees, external object stores or external config includes. */
async function verifyRepository(root: string): Promise<string> {
    const gitDir = join(root, '.git');
    const config = join(gitDir, 'config');

    if (
        !(await localEntry(root, 'directory')) ||
        !(await localEntry(gitDir, 'directory')) ||
        !(await localEntry(join(gitDir, 'objects'), 'directory')) ||
        !(await absent(join(gitDir, 'commondir'))) ||
        !(await absent(join(gitDir, 'config.worktree'))) ||
        !(await absent(join(gitDir, 'objects', 'info', 'alternates'))) ||
        !(await localEntry(config, 'file'))
    ) {
        throw new PreflightFailure(
            'Preflight requires an ordinary Git repository root with local metadata. Linked or external repositories are not supported yet.',
        );
    }

    for (const name of ['HEAD', 'index']) {
        const path = join(gitDir, name);

        if (!(await absent(path)) && !(await localEntry(path, 'file'))) {
            throw new PreflightFailure('Preflight does not follow redirected Git metadata.');
        }
    }

    const handle = await open(config, constants.O_RDONLY | constants.O_NOFOLLOW);

    try {
        const stat = await handle.stat();

        if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) {
            throw new PreflightFailure('Git configuration is not a bounded regular file.');
        }

        const buffer = Buffer.alloc(MAX_CONFIG_BYTES + 1);
        let bytesRead = 0;

        while (bytesRead < buffer.length) {
            const read = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);

            if (!read.bytesRead) {
                break;
            }

            bytesRead += read.bytesRead;
        }

        const content = buffer
            .subarray(0, bytesRead)
            .toString('utf8')
            .replace(/^\uFEFF/u, '');

        // Git config section names are simple ASCII names. Refuse includes
        // and escaped continuations rather than resolve external metadata.
        if (bytesRead > MAX_CONFIG_BYTES || /(^[ \t]*\[[ \t]*include(?:if)?(?=[\s.\]"]|$)|\\\r?\n)/imu.test(content)) {
            throw new PreflightFailure('Preflight does not read external Git configuration includes.');
        }
    } finally {
        await handle.close();
    }

    return gitDir;
}

function metadataEnvironment(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};

    for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR']) {
        if (process.env[key] !== undefined) {
            env[key] = process.env[key];
        }
    }

    return {
        ...env,
        LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: devNull,
        GIT_OPTIONAL_LOCKS: '0',
        GIT_TERMINAL_PROMPT: '0',
        GIT_ALLOW_PROTOCOL: '',
        GIT_NO_LAZY_FETCH: '1',
        GIT_NO_REPLACE_OBJECTS: '1',
    };
}

/** Fixed Git metadata commands only. No arbitrary args from the caller, no shell,
 * model keys, Git environment overrides, optional index writes or fsmonitor. */
function metadataCommand(
    root: string,
    gitDir: string,
    args: readonly string[],
    signal: AbortSignal,
): Promise<{ code: number; stdout: string }> {
    return new Promise((resolve, reject) => {
        execFile(
            // eslint-disable-next-line sonarjs/no-os-command-from-path -- Same local Git executable used by the existing desktop Git views.
            'git',
            [
                '--no-optional-locks',
                `--git-dir=${gitDir}`,
                `--work-tree=${root}`,
                '-c',
                'core.fsmonitor=false',
                '-c',
                'core.untrackedCache=false',
                '-c',
                `core.excludesFile=${devNull}`,
                '-c',
                `core.attributesFile=${devNull}`,
                '-c',
                `core.hooksPath=${devNull}`,
                '-c',
                'submodule.recurse=false',
                ...args,
            ],
            {
                cwd: root,
                env: metadataEnvironment(),
                signal,
                timeout: COMMAND_TIMEOUT_MS,
                maxBuffer: MAX_OUTPUT_BYTES,
                windowsHide: true,
            },
            (error, stdout) => {
                if (signal.aborted) {
                    reject(new Error('Git metadata inspection was cancelled.'));
                } else if (error && typeof error.code !== 'number') {
                    reject(new Error('Git metadata inspection could not finish within its resource limits.'));
                } else {
                    resolve({ code: error ? Number(error.code) : 0, stdout });
                }
            },
        );
    });
}

function pathCount(value: string): number {
    return new Set(value.split('\0').filter(Boolean)).size;
}

export async function repositoryPreflight(
    root: string,
    signal: AbortSignal,
    authorize: () => void,
): Promise<WorkflowArtifact> {
    const command = async (args: readonly string[]) => {
        signal.throwIfAborted();
        authorize();
        const gitDir = await verifyRepository(root);
        signal.throwIfAborted();
        authorize();
        const result = await metadataCommand(root, gitDir, args, signal);
        authorize();
        signal.throwIfAborted();

        return result;
    };
    const required = async (args: readonly string[]): Promise<string> => {
        const result = await command(args);

        if (result.code !== 0) {
            throw new PreflightFailure('Git metadata inspection failed. Check the repository and try again.');
        }

        return result.stdout;
    };
    const branch = await command(['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const head = await command(['rev-parse', '--verify', '--quiet', 'HEAD']);

    if (branch.code > 1 || head.code > 1 || (branch.code !== 0 && head.code !== 0)) {
        throw new PreflightFailure('Git HEAD could not be resolved.');
    }

    const staged = await required([
        'diff',
        '--cached',
        '--name-only',
        '-z',
        '--no-ext-diff',
        '--no-textconv',
        '--no-renames',
    ]);
    const modified = await required(['ls-files', '-z', '--modified', '--deleted']);
    const untracked = await required(['ls-files', '-z', '--others', '--exclude-standard']);
    const conflicts = await required(['ls-files', '-z', '--unmerged']);

    return {
        kind: 'repository-preflight',
        branch: branch.code === 0 ? branch.stdout.trimEnd() : null,
        commit: head.code === 0 ? head.stdout.trimEnd() : null,
        stagedPaths: pathCount(staged),
        worktreeCandidates: pathCount(modified),
        untrackedPaths: pathCount(untracked),
        conflictedPaths: pathCount(
            conflicts
                .split('\0')
                .filter(Boolean)
                .map((entry) => entry.slice(entry.indexOf('\t') + 1))
                .join('\0'),
        ),
    };
}
