import { realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isInside, loadDotEnv } from './util.js';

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

/** Read only the trusted workspace's regular dotenv file; never change the application environment. */
export function loadWorkspaceEnvironment(root: string | undefined, trusted: boolean): Record<string, string> {
    if (!root || !trusted) {
        return {};
    }

    try {
        const directory = realpathSync(root);
        const file = realpathSync(join(directory, '.env'));

        if (!isInside(directory, file) || !statSync(file).isFile()) {
            return {};
        }

        return loadDotEnv(file);
    } catch {
        return {};
    }
}

/** The shell and hooks keep the application's existing environment ahead of project defaults. */
export function workspaceToolEnvironment(
    variables: Readonly<Record<string, string>>,
    applicationEnvironment: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
    return { ...variables, ...applicationEnvironment };
}
