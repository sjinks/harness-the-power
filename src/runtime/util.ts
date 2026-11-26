import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { parseEnv } from 'node:util';

/** Parses a `.env` file into a plain object without touching `process.env`. */
/** A request the harness answers with this status instead of 500. */
export class RouteError extends Error {
    constructor(
        message: string,
        readonly status: number,
    ) {
        super(message);
    }
}

export function loadDotEnv(file: string): Record<string, string> {
    if (!existsSync(file)) {
        return {};
    }
    try {
        const values: Record<string, string> = {};
        for (const [key, value] of Object.entries(parseEnv(readFileSync(file, 'utf8')))) {
            if (value !== undefined) {
                values[key] = value;
            }
        }
        return values;
    } catch {
        return {};
    }
}

/** Resolves `candidate` and checks it stays inside `root`; returns the absolute path or `undefined`. */
export function resolveInside(root: string, candidate: string): string | undefined {
    const absolute = resolve(root, candidate);
    return isInside(root, absolute) ? absolute : undefined;
}

export function isInside(root: string, candidate: string): boolean {
    const base = root.endsWith(sep) ? root : `${root}${sep}`;
    return candidate === root || candidate.startsWith(base);
}

/** True when a `candidate` path lies inside any of the allowed roots. */
export function isAllowedPath(candidate: string, roots: readonly string[]): boolean {
    return roots.some((root) => isInside(root, candidate));
}

/** Workspace-relative POSIX path, or the absolute path when the file is outside the workspace. */
export function displayRelative(root: string, absolute: string): string {
    return isInside(root, absolute) ? relative(root, absolute).split(sep).join('/') || '.' : absolute;
}

export function trimToSnippet(text: string, length: number): string {
    const snippet = text.replace(/\s+/g, ' ').trim();
    return snippet.length > length ? `${snippet.slice(0, length - 1)}…` : snippet;
}
