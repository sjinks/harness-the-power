import { existsSync, readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { parseEnv } from 'node:util';

/** JSON.stringify can return undefined for top-level undefined, functions, or symbols. */
export function stringifyJson(
    value: unknown,
    replacer?: ((key: string, value: unknown) => unknown) | null,
    space?: number,
): string | undefined {
    return JSON.stringify(value, replacer ?? undefined, space);
}

/** A request the harness answers with this status instead of 500. */
export class RouteError extends Error {
    public constructor(
        message: string,
        public readonly status: number,
    ) {
        super(message);
    }
}

/** The first value that is neither missing nor empty. A string is certain when the last candidate is one. */
export function firstNonEmpty(...values: [string | undefined, string, ...(string | undefined)[]]): string;
export function firstNonEmpty(...values: (string | undefined)[]): string | undefined;

export function firstNonEmpty(...values: (string | undefined)[]): string | undefined {
    return values.find((value) => value !== undefined && value !== '');
}

/** Shown for anything a folder defines that runs in this process and waits until the user trusts the folder. */
export const WAITING_FOR_TRUST = 'Waiting for you to trust this workspace before starting its servers';

/** Parses a `.env` file into a plain object without touching `process.env`. */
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

export function isInside(root: string, candidate: string): boolean {
    const base = root.endsWith(sep) ? root : `${root}${sep}`;

    return candidate === root || candidate.startsWith(base);
}

/** Resolves `candidate` and checks it stays inside `root`; returns the absolute path or `undefined`. */
export function resolveInside(root: string, candidate: string): string | undefined {
    const absolute = resolve(root, candidate);

    return isInside(root, absolute) ? absolute : undefined;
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
    const snippet = text.replace(/\s+/gu, ' ').trim();

    return snippet.length > length ? `${snippet.slice(0, length - 1)}…` : snippet;
}

/**
 * Parses JSON that may also contain `//` and block comments and trailing commas, which VS Code accepts in the files
 * it asks users to edit by hand. Returns `undefined` when the text is not valid even then.
 */
export function parseJsonc(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        // Not plain JSON: try again without what JSON does not allow.
    }

    const withoutComments = text.replace(/"(?:[^"\\]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu, (token) =>
        token.startsWith('"') ? token : ' ',
    );
    // A comment that is never closed is not removed above. Left as it is, it would turn the rest of the file into an
    // error at best, so the text is refused; a `/*` inside a string is not a comment.
    const leftovers = /"(?:[^"\\]|\\.)*"|\/\*/gu;

    for (const match of withoutComments.matchAll(leftovers)) {
        if (match[0] === '/*') {
            return undefined;
        }
    }

    const withoutTrailingCommas = withoutComments.replace(/"(?:[^"\\]|\\.)*"|,\s*(?=[}\]])/gu, (token) =>
        token.startsWith('"') ? token : '',
    );

    try {
        return JSON.parse(withoutTrailingCommas);
    } catch {
        return undefined;
    }
}
