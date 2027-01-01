import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import type { GitFileInfo, GitStatus } from '../shared/protocol.js';

const MAX_BUFFER = 64 * 1024 * 1024;
const MAX_UNTRACKED_BYTES = 2 * 1024 * 1024;

export interface GitResult {
    code: number;
    stdout: string;
    stderr: string;
}

/** Runs `git` with a minimal environment so credentials loaded for model providers never reach hooks or helpers. */
export async function git(cwd: string, args: string[], input?: string): Promise<GitResult> {
    const env: NodeJS.ProcessEnv = {};

    for (const key of [
        'PATH',
        'HOME',
        'USER',
        'LANG',
        'SSH_AUTH_SOCK',
        'GIT_SSH',
        'GIT_SSH_COMMAND',
        'GIT_TERMINAL_PROMPT',
        'XDG_CONFIG_HOME',
    ]) {
        if (process.env[key] !== undefined) {
            env[key] = process.env[key];
        }
    }

    for (const [key, value] of Object.entries(process.env)) {
        if (key.startsWith('GIT_') && value !== undefined) {
            env[key] = value;
        }
    }

    // Some callers classify Git diagnostics; keep them independent of the user's UI locale.
    env.LC_ALL = 'C';

    return new Promise((resolve) => {
        // Git is found through `PATH`, like any command a user runs in a terminal.
        const child = execFile(
            // eslint-disable-next-line sonarjs/no-os-command-from-path
            'git',
            args,
            { cwd, env, maxBuffer: MAX_BUFFER, windowsHide: true },
            (error, stdout, stderr) => {
                if (error) {
                    const code = error.code;
                    // Exit 1 can mean a successful check-ignore probe with no matches.
                    resolve({ code: typeof code === 'number' ? code : -1, stdout, stderr });

                    return;
                }

                resolve({ code: 0, stdout, stderr });
            },
        );

        if (input !== undefined) {
            // An early Git failure is reported by execFile; do not also throw an unhandled EPIPE.
            child.stdin?.on('error', () => undefined);
            child.stdin?.end(input);
        }
    });
}

function toStatus(xy: string): { status: GitFileInfo['status']; staged: boolean } {
    const [index, worktree] = [xy.at(0) ?? ' ', xy.at(1) ?? ' '];

    if (xy === '??') {
        return { status: 'untracked', staged: false };
    }

    if (['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(xy)) {
        return { status: 'conflicted', staged: false };
    }

    const letter = worktree !== ' ' ? worktree : index;
    let status: GitFileInfo['status'];

    if (letter === 'D') {
        status = 'deleted';
    } else if (letter === 'A') {
        status = 'added';
    } else if (letter === 'R' || letter === 'C') {
        status = 'renamed';
    } else {
        status = 'modified';
    }

    return { status, staged: index !== ' ' };
}

async function countLines(root: string, path: string): Promise<number> {
    try {
        const content = await readFile(`${root}/${path}`);

        if (content.length > MAX_UNTRACKED_BYTES || content.includes(0)) {
            return 0;
        }

        const text = content.toString('utf8');

        if (text.length === 0) {
            return 0;
        }

        return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
    } catch {
        return 0;
    }
}

/** One `git status` for the Changes panel, with per-file line counts from `git diff --numstat`. */
export async function gitStatus(root: string): Promise<GitStatus> {
    const inside = await git(root, ['rev-parse', '--is-inside-work-tree']);

    if (inside.code !== 0 || inside.stdout.trim() !== 'true') {
        return { isRepo: false, files: [] };
    }

    const status = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);

    if (status.code !== 0) {
        return { isRepo: true, files: [], error: status.stderr.trim() || `git status exited with ${status.code}` };
    }

    // In the -z porcelain format every record is `XY path`; renames and copies add the original path as the next record.
    const records = status.stdout.split('\0').filter((entry) => entry.length > 0);
    const files = new Map<string, GitFileInfo>();

    for (let index = 0; index < records.length; index += 1) {
        const record = records[index];
        const xy = record.slice(0, 2);
        const entry: GitFileInfo = { path: record.slice(3), ...toStatus(xy), additions: 0, deletions: 0 };

        if (xy.startsWith('R') || xy.startsWith('C')) {
            entry.previousPath = records[index + 1];
            index += 1;
        }

        files.set(entry.path, entry);
    }

    const hasHead = (await git(root, ['rev-parse', '--verify', '-q', 'HEAD'])).code === 0;
    const numstat = await git(root, ['diff', '--numstat', '-z', ...(hasHead ? ['HEAD'] : []), '--']);

    if (numstat.code === 0) {
        const fields = numstat.stdout.split('\0').filter((entry) => entry.length > 0);

        for (let index = 0; index < fields.length; index += 1) {
            const [added, deleted, path] = fields[index].split('\t');
            // With -z a rename or copy has an empty path field followed by the new and the original path.
            const target = path || fields[index + 1];

            if (!path) {
                index += 2;
            }

            const entry = target ? files.get(target) : undefined;

            if (entry) {
                entry.additions = Number(added) || 0;
                entry.deletions = Number(deleted) || 0;
            }
        }
    }

    for (const entry of files.values()) {
        if (entry.status === 'untracked') {
            entry.additions = await countLines(root, entry.path);
        }
    }

    return { isRepo: true, files: [...files.values()] };
}

/** Content of a file as committed on `ref`, or `undefined` when it does not exist there (new file). */
export async function gitShow(root: string, ref: string, path: string): Promise<string | undefined> {
    const result = await git(root, ['show', `${ref}:${path}`]);

    return result.code === 0 ? result.stdout : undefined;
}

export async function gitDiff(root: string, path: string, staged: boolean): Promise<string> {
    const result = await git(root, ['diff', '--no-color', ...(staged ? ['--cached'] : ['HEAD']), '--', path]);

    return result.code === 0 ? result.stdout : '';
}

export async function gitIsRepo(root: string): Promise<boolean> {
    const result = await git(root, ['rev-parse', '--is-inside-work-tree']);

    return result.code === 0 && result.stdout.trim() === 'true';
}

export async function gitBranch(root: string): Promise<string | undefined> {
    const branch = await git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);

    if (branch.code !== 0) {
        return undefined;
    }

    if (branch.stdout.trim() === 'HEAD') {
        const commit = await git(root, ['rev-parse', '--short', 'HEAD']);

        return commit.code === 0 ? commit.stdout.trim() : 'HEAD';
    }

    return branch.stdout.trim();
}
