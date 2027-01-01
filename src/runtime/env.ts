import {
    type BigIntStats,
    closeSync,
    constants,
    fstatSync,
    lstatSync,
    openSync,
    readFileSync,
    realpathSync,
} from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { loadDotEnv } from './util.js';

/**
 * Loads variables from a `.env` file into `process.env` without overriding anything already set, so the shell
 * environment and the app-level `.env` keep precedence over other files. Returns the variables it set.
 */
export function loadEnvFile(file: string): Record<string, string> {
    const applied: Record<string, string> = {};

    for (const [key, value] of Object.entries(loadDotEnv(file))) {
        if (process.env[key] === undefined) {
            process.env[key] = value;
            applied[key] = value;
        }
    }

    return applied;
}

interface WorkspaceEnvironmentRead {
    variables: Record<string, string>;
    ignoredReason?: string;
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
    return left.dev === right.dev && left.ino === right.ino;
}

/**
 * Read a regular, non-linked dotenv entry from the canonical workspace root established by open().
 * The descriptor checks detect substitutions but are not a kernel-enforced directory-relative open.
 * A trusted folder and its ancestors must not be concurrently controlled by an untrusted writer.
 */
export function readWorkspaceEnvironment(root: string | undefined, trusted: boolean): WorkspaceEnvironmentRead {
    if (!root || !trusted) {
        return { variables: {} };
    }

    const ignored = (reason: string): WorkspaceEnvironmentRead => ({ variables: {}, ignoredReason: reason });
    let fd: number | undefined;
    let rootVerified = false;
    let found = false;

    try {
        const originalRoot = lstatSync(root, { bigint: true });

        if (!originalRoot.isDirectory() || realpathSync(root) !== root) {
            return ignored('the trusted workspace root has changed');
        }

        rootVerified = true;
        const file = join(root, '.env');
        const entry = lstatSync(file, { bigint: true });
        found = true;

        if (!entry.isFile() || realpathSync(file) !== file) {
            return ignored('expected a regular .env file, not a link');
        }

        // On POSIX, refuse a replaced symlink and avoid blocking on a replaced FIFO. Verify identity
        // on every platform, and parse the opened descriptor rather than reopening its pathname.
        const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
        fd = openSync(file, flags);
        const opened = fstatSync(fd, { bigint: true });

        if (
            !opened.isFile() ||
            !sameFile(entry, opened) ||
            !sameFile(originalRoot, lstatSync(root, { bigint: true })) ||
            realpathSync(root) !== root ||
            realpathSync(file) !== file ||
            !sameFile(opened, lstatSync(file, { bigint: true }))
        ) {
            return ignored('the .env file or workspace root changed during opening');
        }

        const variables: Record<string, string> = {};

        for (const [key, value] of Object.entries(parseEnv(readFileSync(fd, 'utf8')))) {
            if (value !== undefined) {
                variables[key] = value;
            }
        }

        return { variables };
    } catch (error) {
        if (rootVerified && !found && error instanceof Error && 'code' in error && error.code === 'ENOENT') {
            return { variables: {} };
        }

        return ignored('could not safely read the .env file');
    } finally {
        if (fd !== undefined) {
            closeSync(fd);
        }
    }
}

/** Pure environment merge; on Windows values override case-insensitively in layer order. */
export function mergeEnvironment(
    layers: readonly NodeJS.ProcessEnv[],
    platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
    return Object.fromEntries(
        layers.flatMap((layer) =>
            Object.entries(layer).map(([key, value]) => [platform === 'win32' ? key.toUpperCase() : key, value]),
        ),
    );
}

export function environmentValue(
    environment: NodeJS.ProcessEnv,
    key: string,
    platform: NodeJS.Platform = process.platform,
): string | undefined {
    if (platform !== 'win32') {
        return environment[key];
    }

    return mergeEnvironment([environment], platform)[key.toUpperCase()];
}

/** The shell and hooks keep the application's existing environment ahead of project defaults. */
export function workspaceToolEnvironment(
    variables: Readonly<Record<string, string>>,
    applicationEnvironment: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
    return mergeEnvironment([variables, applicationEnvironment], platform);
}
