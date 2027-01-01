import type { MastraDBMessage } from '@mastra/client-js';
import { type ChatImage, isImageMediaType } from '../../shared/file-context';

export function pendingUserMessage(id: string, text: string, images?: ChatImage[]): MastraDBMessage {
    return {
        id,
        role: 'user',
        createdAt: new Date(),
        content: {
            format: 2,
            parts: [
                { type: 'text', text },
                ...(images ?? []).map(({ data, filename, mediaType }) => ({
                    type: 'file' as const,
                    data,
                    mimeType: mediaType,
                    filename,
                })),
            ],
        },
    };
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

export function userMessageImages(message: MastraDBMessage): { url: string; filename: string }[] {
    const parts: unknown[] = [...message.content.parts];
    const signal = message.content.parts.find((part) => part.type === 'data-user-message');
    const data = signal && 'data' in signal ? signal.data : undefined;

    if (typeof data === 'object' && data !== null && 'contents' in data && Array.isArray(data.contents)) {
        const contents: unknown[] = data.contents;
        parts.push(...contents);
    }

    return parts.flatMap((part) => {
        if (!part || typeof part !== 'object' || !('type' in part) || part.type !== 'file') {
            return [];
        }

        const mediaType =
            ('mediaType' in part ? part.mediaType : undefined) ?? ('mimeType' in part ? part.mimeType : undefined);

        if (typeof mediaType !== 'string' || !isImageMediaType(mediaType)) {
            return [];
        }

        const url = ('url' in part ? part.url : undefined) ?? ('data' in part ? part.data : undefined);

        if (typeof url !== 'string' || !url.startsWith(`data:${mediaType};base64,`)) {
            return [];
        }

        return [
            {
                url,
                filename: 'filename' in part && typeof part.filename === 'string' ? part.filename : 'Attached image',
            },
        ];
    });
}
