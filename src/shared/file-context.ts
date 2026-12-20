import { FILE_CONTEXT_NOTICE } from '../runtime/prompts/guidance.js';

export const FILE_CONTEXT_LIMITS = { files: 100, fileBytes: 256 * 1024, totalBytes: 1024 * 1024 } as const;
export const IMAGE_MEDIA_TYPES = ['image/webp', 'image/png', 'image/jpeg', 'image/gif'] as const;
export const IMAGE_CONTEXT_LIMIT = 5 * 1024 * 1024;
export interface ChatImage {
    filename: string;
    mediaType: (typeof IMAGE_MEDIA_TYPES)[number];
    data: string;
}

export function isImageMediaType(value: string): value is ChatImage['mediaType'] {
    return IMAGE_MEDIA_TYPES.some((type) => type === value);
}

export interface ChatAttachment {
    name: string;
    content: string;
    bytes: number;
}

/** A bounded text snapshot, embedded in the persisted user message rather than reread on replay. */
export interface FileContextSnapshot {
    workspacePath: string;
    capturedAt: string;
    selections: string[];
    files: { path: string; content: string; bytes: number }[];
    excluded: { path: string; reason: string }[];
    attachments?: ChatAttachment[];
    images?: ChatImage[];
    bytes: number;
}

export const FILE_CONTEXT_POLICY =
    'Secure collection currently requires Linux with /proc mounted. Folders include nested UTF-8 text files. Git-ignored paths (in Git workspaces), .git, node_modules, dist, build and coverage are excluded. Symlinks, binary and invalid UTF-8 files are reported, not followed. Maximum: 100 files, 256 KiB per file, 1 MiB total, 5,000 scanned entries, depth 32. No content is truncated. Snapshots are taken when added and sent verbatim.';

export function withFileContext(prompt: string, snapshot?: FileContextSnapshot): string {
    if (!snapshot || (snapshot.images?.length && !snapshot.files.length && !snapshot.attachments?.length)) {
        return prompt;
    }
    const { images: _images, ...textSnapshot } = snapshot;
    return [
        prompt,
        '## Selected file context',
        FILE_CONTEXT_NOTICE,
        ...(snapshot.attachments?.length ? ['Local attachments are identified by filename.'] : []),
        `\`\`\`json\n${JSON.stringify(textSnapshot, null, 2)}\n\`\`\``,
    ].join('\n\n');
}
