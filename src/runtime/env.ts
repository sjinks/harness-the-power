import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

/**
 * Loads variables from a `.env` file into `process.env` without overriding anything already set,
 * so the shell environment and the app-level `.env` keep precedence over workspace files.
 */
export function loadEnvFile(file: string): boolean {
    if (!existsSync(file)) {
        return false;
    }
    const parsed = parseEnv(readFileSync(file, 'utf8'));
    for (const [key, value] of Object.entries(parsed)) {
        process.env[key] ??= value;
    }
    return true;
}
