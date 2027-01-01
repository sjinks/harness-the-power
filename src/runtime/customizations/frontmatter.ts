import matter from 'gray-matter';

export interface Frontmatter {
    data: Record<string, unknown>;
    content: string;
    error?: string;
}

/**
 * Splits YAML frontmatter from a Markdown body. Unparseable front matter yields an empty body plus `error`.
 *
 * The empty options object is deliberate: without it the library answers from a cache it keeps across calls, and a
 * document whose front matter failed once comes back from that cache as a valid one without any.
 */
export function parseFrontmatter(text: string): Frontmatter {
    try {
        const parsed = matter(text, {});
        const data: Record<string, unknown> = {};

        for (const [key, value] of Object.entries(parsed.data)) {
            if (value !== null && value !== undefined) {
                data[key] = value;
            }
        }

        return { data, content: parsed.content.trim() };
    } catch (error) {
        return { data: {}, content: '', error: error instanceof Error ? error.message : String(error) };
    }
}

export function asString(value: unknown): string | undefined {
    if (typeof value === 'string') {
        const trimmed = value.trim();

        return trimmed.length > 0 ? trimmed : undefined;
    }

    if (typeof value === 'number' || typeof value === 'boolean') {
        return String(value);
    }

    return undefined;
}

/** Accepts a YAML list or a comma-separated string. */
export function asStringList(value: unknown): string[] | undefined {
    if (Array.isArray(value)) {
        const items = value.map((item) => asString(item)).filter((item): item is string => item !== undefined);

        return items.length > 0 ? items : undefined;
    }

    const text = asString(value);

    if (text === undefined) {
        return undefined;
    }

    const items = text
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0);

    return items.length > 0 ? items : undefined;
}

/**
 * Reads `argument-hint`. It is written in brackets, and an unquoted `[scope]` reaches here as a list with one item,
 * so a list is rendered back into brackets.
 */
export function asArgumentHint(value: unknown): string | undefined {
    if (Array.isArray(value)) {
        const items = value.map(asString).filter((item): item is string => item !== undefined);

        return items.length > 0 ? `[${items.join(', ')}]` : undefined;
    }

    return asString(value);
}

export function asBoolean(value: unknown): boolean | undefined {
    if (typeof value === 'boolean') {
        return value;
    }

    if (value === 'true') {
        return true;
    }

    if (value === 'false') {
        return false;
    }

    return undefined;
}
