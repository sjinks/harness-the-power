import type { MastraDBMessage } from '@mastra/client-js';

export function pendingUserMessage(id: string, text: string): MastraDBMessage {
    return { id, role: 'user', createdAt: new Date(), content: { format: 2, parts: [{ type: 'text', text }] } };
}

export function isUserMessage(message: MastraDBMessage): boolean {
    return (
        message.role === 'user' ||
        (message.role === 'signal' &&
            (message.content as { metadata?: { signal?: { type?: string } } }).metadata?.signal?.type === 'user')
    );
}

/** Stored questions have text parts. Mastra streams the same text in a user-message data part. */
export function userMessageTextParts(message: MastraDBMessage): string[] {
    const parts = message.content.parts;
    const text = parts.flatMap((part) => (part.type === 'text' ? [part.text] : []));
    if (text.length > 0) {
        return text;
    }
    const signal = parts.find((part) => part.type === 'data-user-message');
    const data = signal && 'data' in signal ? signal.data : undefined;
    const contents = typeof data === 'object' && data !== null && 'contents' in data ? data.contents : undefined;
    if (typeof contents === 'string') {
        return [contents];
    }
    return Array.isArray(contents)
        ? contents.flatMap((part: unknown) =>
              typeof part === 'object' &&
              part !== null &&
              'type' in part &&
              part.type === 'text' &&
              'text' in part &&
              typeof part.text === 'string'
                  ? [part.text]
                  : [],
          )
        : [];
}
