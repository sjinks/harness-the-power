const MERGERY_ASSIGNMENT_LABEL = 'Mergery assignment';

export const MERGERY_ASSIGNMENT_PREFIX = `${MERGERY_ASSIGNMENT_LABEL}:\n\n`;
export const MERGERY_TITLE_FALLBACK = MERGERY_ASSIGNMENT_LABEL;

function nonemptyText(value: unknown): string | undefined {
    return typeof value === 'string' ? value.trim() || undefined : undefined;
}

/** General and Thread assignments carry the actual request inside a transport envelope. */
export function mergeryTitleText(content: string): string | undefined {
    if (!content.startsWith(MERGERY_ASSIGNMENT_PREFIX)) {
        return undefined;
    }

    const input = content.slice(MERGERY_ASSIGNMENT_PREFIX.length).trim();

    if (!input) {
        return undefined;
    }

    let envelope: unknown;

    try {
        envelope = JSON.parse(input);
    } catch {
        // Older callers can submit a plain request. Never expose malformed JSON as a title.
        return input.startsWith('{') ? undefined : input;
    }

    if (typeof envelope === 'string') {
        return nonemptyText(envelope);
    }

    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
        return undefined;
    }

    const direct = 'text' in envelope ? nonemptyText(envelope.text) : undefined;

    if (direct) {
        return direct;
    }

    const message = 'message' in envelope ? envelope.message : undefined;

    return message && typeof message === 'object' && 'text' in message ? nonemptyText(message.text) : undefined;
}

/** Old automatically generated snippets include the connector wrapper; pinned titles are handled by the caller. */
export function isLegacyMergeryTitle(title: string): boolean {
    return title.startsWith(`${MERGERY_ASSIGNMENT_LABEL}: `);
}

/** The linked chat is named from its first genuine stored assignment. */
export function firstMergeryTitleRequest(messages: Iterable<{ role: string; content: string }>) {
    for (const message of messages) {
        if (message.role === 'user') {
            const text = mergeryTitleText(message.content);

            if (text) {
                return { text, original: message.content };
            }
        }
    }

    return undefined;
}
