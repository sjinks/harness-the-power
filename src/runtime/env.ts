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

/** Undoes a `loadEnvFile` for every variable that still holds the value the file gave it. */
export function unloadEnvFile(applied: Record<string, string>): void {
    for (const [key, value] of Object.entries(applied)) {
        if (process.env[key] === value) {
            Reflect.deleteProperty(process.env, key);
        }
    }
}
