import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { WorkflowArtifact } from '../../shared/workflows.js';
import { isInside, resolveGitExecutable } from './git-executable.js';
import {
    MAX_CONFIG_BYTES,
    PreflightFailure,
    absent,
    boundedFile,
    verifyMetadataTree,
    verifyRepository,
} from './repository-metadata.js';

const COMMAND_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_INDEX_BYTES = 32 * 1024 * 1024;
const EMPTY_CONFIG = 'empty-git-config';
const EMPTY_HOOKS = 'empty-hooks';

function metadataEnvironment(executable: string, scratch: string, objects?: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};

    for (const key of ['SystemRoot', 'WINDIR']) {
        if (process.env[key] !== undefined) {
            env[key] = process.env[key];
        }
    }

    return {
        ...env,
        PATH: dirname(executable),
        HOME: scratch,
        USERPROFILE: scratch,
        XDG_CONFIG_HOME: scratch,
        TMPDIR: scratch,
        TMP: scratch,
        TEMP: scratch,
        GIT_INDEX_FILE: join(scratch, 'index'),
        ...(objects === undefined ? {} : { GIT_OBJECT_DIRECTORY: objects }),
        LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: join(scratch, EMPTY_CONFIG),
        GIT_CONFIG_SYSTEM: join(scratch, EMPTY_CONFIG),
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
    executable: string,
    scratch: string,
    root: string,
    gitDir: string,
    args: readonly string[],
    signal: AbortSignal,
    objects?: string,
): Promise<{ code: number; stdout: string }> {
    return new Promise((resolve, reject) => {
        execFile(
            executable,
            [
                '--no-optional-locks',
                `--git-dir=${gitDir}`,
                `--work-tree=${root}`,
                '-c',
                'core.fsmonitor=false',
                '-c',
                'core.splitIndex=false',
                '-c',
                'core.untrackedCache=false',
                '-c',
                `core.excludesFile=${join(scratch, EMPTY_CONFIG)}`,
                '-c',
                `core.attributesFile=${join(scratch, EMPTY_CONFIG)}`,
                '-c',
                `core.hooksPath=${join(scratch, EMPTY_HOOKS)}`,
                '-c',
                'submodule.recurse=false',
                ...args,
            ],
            {
                cwd: scratch,
                env: metadataEnvironment(executable, scratch, objects),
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

/** Git itself validates the actual index format in a private synthetic
 * repository, with no objects or shared-index files from the real repository.
 * A split index that references its shared base cannot be read here and is
 * refused; no Git command ever opens the original index. */
async function validateIndex(
    executable: string,
    scratch: string,
    index: Buffer | undefined,
    objectFormat: string,
    signal: AbortSignal,
): Promise<void> {
    await mkdir(join(scratch, 'objects'));
    await mkdir(join(scratch, 'refs'));
    await writeFile(join(scratch, 'HEAD'), 'ref: refs/heads/validation\n', { flag: 'wx', mode: 0o600 });
    const config =
        objectFormat === 'sha256'
            ? '[core]\nrepositoryformatversion=1\nbare=false\n[extensions]\nobjectformat=sha256\n'
            : '[core]\nrepositoryformatversion=0\nbare=false\n';

    await writeFile(join(scratch, 'config'), config, { flag: 'wx', mode: 0o600 });

    if (index !== undefined) {
        await writeFile(join(scratch, 'index'), index, { flag: 'wx', mode: 0o600 });
    }

    const result = await metadataCommand(executable, scratch, scratch, scratch, ['ls-files', '--stage', '-z'], signal);

    if (result.code !== 0) {
        throw new PreflightFailure('Preflight does not support split, external, or unreadable Git indexes.');
    }
}

async function inspectRepository(
    root: string,
    executable: string,
    scratch: string,
    signal: AbortSignal,
    authorize: () => void,
): Promise<WorkflowArtifact> {
    const checkAuthorization = () => {
        authorize();
        signal.throwIfAborted();
    };
    // Only repository identity commands use the original Git metadata.
    // Every index-reading command below uses the synthetic private Git directory.
    const identity = async (args: readonly string[]) => {
        checkAuthorization();
        const gitDir = await verifyRepository(root);
        checkAuthorization();
        const result = await metadataCommand(executable, scratch, root, gitDir, args, signal);
        checkAuthorization();

        return result;
    };
    const snapshot = async (args: readonly string[], needsObjects = false): Promise<string> => {
        checkAuthorization();
        const gitDir = await verifyRepository(root);

        if (needsObjects) {
            await verifyMetadataTree(gitDir, checkAuthorization);
        }

        checkAuthorization();
        const result = await metadataCommand(
            executable,
            scratch,
            root,
            scratch,
            args,
            signal,
            needsObjects ? join(gitDir, 'objects') : undefined,
        );

        checkAuthorization();

        if (result.code !== 0) {
            throw new PreflightFailure('Git metadata inspection failed. Check the repository and try again.');
        }

        return result.stdout;
    };

    checkAuthorization();
    const gitDir = await verifyRepository(root);
    await verifyMetadataTree(gitDir, checkAuthorization);
    const sourceIndex = join(gitDir, 'index');
    const format = await identity(['rev-parse', '--show-object-format']);
    const objectFormat = format.stdout.trim();

    if (format.code !== 0) {
        throw new PreflightFailure(`Git object-format inspection failed (exit code ${format.code}).`);
    }

    if (objectFormat !== 'sha1' && objectFormat !== 'sha256') {
        throw new PreflightFailure('Preflight does not support this Git object format.');
    }

    checkAuthorization();
    const index = (await absent(sourceIndex)) ? undefined : await boundedFile(sourceIndex, MAX_INDEX_BYTES);
    checkAuthorization();
    await validateIndex(executable, scratch, index, objectFormat, signal);
    checkAuthorization();

    // Preserve the repository's local exclude list without passing its config
    // or any shared-index files to the private Git directory.
    const exclude = join(gitDir, 'info', 'exclude');

    if (!(await absent(exclude))) {
        const content = await boundedFile(exclude, MAX_CONFIG_BYTES);
        checkAuthorization();
        await mkdir(join(scratch, 'info'));
        await writeFile(join(scratch, 'info', 'exclude'), content, { flag: 'wx', mode: 0o600 });
    }

    const branch = await identity(['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const head = await identity(['rev-parse', '--verify', '--quiet', 'HEAD']);
    const commit = head.code === 0 ? head.stdout.trimEnd() : null;

    if (
        branch.code > 1 ||
        head.code > 1 ||
        (branch.code !== 0 && head.code !== 0) ||
        (commit !== null && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit))
    ) {
        throw new PreflightFailure('Git HEAD could not be resolved.');
    }

    const staged = await snapshot(
        [
            'diff',
            '--cached',
            '--name-only',
            '-z',
            '--no-ext-diff',
            '--no-textconv',
            '--no-renames',
            ...(commit === null ? [] : [commit]),
            '--',
        ],
        true,
    );
    // Do not use --modified: Git can invoke clean filters for racy entries.
    const deleted = await snapshot(['ls-files', '-z', '--deleted']);
    const untracked = await snapshot(['ls-files', '-z', '--others', '--exclude-standard']);
    const conflicts = await snapshot(['ls-files', '-z', '--unmerged']);

    return {
        id: randomUUID(),
        kind: 'repository-preflight',
        branch: branch.code === 0 ? branch.stdout.trimEnd() : null,
        commit,
        stagedPaths: pathCount(staged),
        deletedPaths: pathCount(deleted),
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

export async function repositoryPreflight(
    root: string,
    signal: AbortSignal,
    authorize: () => void,
    dataDir: string,
): Promise<WorkflowArtifact> {
    signal.throwIfAborted();
    authorize();
    const executable = await resolveGitExecutable(root);

    if (!executable) {
        throw new PreflightFailure('No trusted Git executable is available in the absolute host PATH.');
    }

    const storage = await realpath(dataDir);

    if (isInside(root, storage)) {
        throw new PreflightFailure('Preflight requires private application storage outside the workspace.');
    }

    authorize();
    signal.throwIfAborted();
    const scratch = await mkdtemp(join(storage, 'workflow-preflight-'));

    try {
        // Git for Windows may reject a null-device path as a config or
        // attribute file. Regular empty files preserve isolation on every OS.
        await writeFile(join(scratch, EMPTY_CONFIG), '', { flag: 'wx', mode: 0o600 });
        await mkdir(join(scratch, EMPTY_HOOKS), { mode: 0o700 });

        return await inspectRepository(root, executable, scratch, signal, authorize);
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
}
