import {
    type ChatImage,
    FILE_CONTEXT_LIMITS,
    IMAGE_CONTEXT_LIMIT,
    isImageMediaType,
    matchesImageSignature,
} from '../shared/file-context.js';
import { RouteError } from './util.js';

export function readMessageImages(input: unknown): ChatImage[] | undefined {
    if (input === undefined) {
        return undefined;
    }

    if (!Array.isArray(input) || input.length > FILE_CONTEXT_LIMITS.files) {
        throw new RouteError('Invalid image attachments.', 400);
    }

    let totalBytes = 0;

    return input.map((value: unknown) => {
        if (
            !value ||
            typeof value !== 'object' ||
            !('filename' in value) ||
            typeof value.filename !== 'string' ||
            !value.filename.trim() ||
            !('mediaType' in value) ||
            typeof value.mediaType !== 'string' ||
            !isImageMediaType(value.mediaType) ||
            !('data' in value) ||
            typeof value.data !== 'string'
        ) {
            throw new RouteError('Invalid image attachment.', 400);
        }

        const prefix = `data:${value.mediaType};base64,`;

        if (!value.data.startsWith(prefix)) {
            throw new RouteError('Invalid image attachment data.', 400);
        }

        const base64 = value.data.slice(prefix.length);

        if (base64.length > Math.ceil(IMAGE_CONTEXT_LIMIT / 3) * 4) {
            throw new RouteError('Images are limited to 5 MiB in total.', 400);
        }

        const buffer = Buffer.from(base64, 'base64');

        if (!buffer.length || buffer.toString('base64') !== base64) {
            throw new RouteError('Invalid image attachment data.', 400);
        }

        if (!matchesImageSignature(value.mediaType, buffer)) {
            throw new RouteError('Image content does not match its declared format.', 400);
        }

        totalBytes += buffer.length;

        if (totalBytes > IMAGE_CONTEXT_LIMIT) {
            throw new RouteError('Images are limited to 5 MiB in total.', 400);
        }

        return { filename: value.filename, mediaType: value.mediaType, data: value.data };
    });
}

export function messageWithImages(content: string, images?: ChatImage[]) {
    return images?.length
        ? [{ type: 'text' as const, text: content }, ...images.map((image) => ({ type: 'file' as const, ...image }))]
        : content;
}
