import {
    type ChatAttachment,
    type ChatImage,
    FILE_CONTEXT_LIMITS,
    type FileContextSnapshot,
    IMAGE_CONTEXT_LIMIT,
    isImageMediaType,
    matchesImageSignature,
} from '../../shared/file-context';
import type { AppController } from '../state/controller';

export function contextScope(workspacePath?: string, threadId?: string): string {
    return JSON.stringify([workspacePath ?? null, threadId ?? null]);
}

export function setContextDraft(app: AppController, scope: string, snapshot?: FileContextSnapshot): void {
    app.set((state) => {
        const contextDrafts = new Map(state.contextDrafts);

        if (snapshot) {
            contextDrafts.set(scope, snapshot);
        } else {
            contextDrafts.delete(scope);
        }

        return { contextDrafts };
    });
}

function isWindowsWorkspace(path: string): boolean {
    return /^(?:[a-zA-Z]:[\\/]|\\\\)/u.test(path);
}

export function joinContextPath(parent: string, name: string): string {
    const child = isWindowsWorkspace(parent) ? name.replaceAll('\\', '/') : name;

    return `${parent.endsWith('/') ? parent.slice(0, -1) : parent}/${child}`;
}

export function setPromptDraft(
    app: AppController,
    scope: string,
    update: string | ((current: string) => string),
): void {
    app.set((state) => {
        const promptDrafts = new Map(state.promptDrafts);
        const value = typeof update === 'function' ? update(promptDrafts.get(scope) ?? '') : update;

        if (value) {
            promptDrafts.set(scope, value);
        } else {
            promptDrafts.delete(scope);
        }

        return { promptDrafts };
    });
}

export interface ComposerDraft {
    text: string;
    context?: FileContextSnapshot;
    disabledTools?: readonly string[];
}

export function setToolDraft(app: AppController, scope: string, disabledTools: readonly string[] = []): void {
    app.set((state) => {
        const toolDrafts = new Map(state.toolDrafts);

        if (disabledTools.length) {
            toolDrafts.set(scope, disabledTools);
        } else {
            toolDrafts.delete(scope);
        }

        return { toolDrafts };
    });
}

export function transferComposerDraft(
    app: AppController,
    workspacePath: string | undefined,
    threadId: string,
    draft: ComposerDraft,
): void {
    const source = contextScope(workspacePath);
    const target = contextScope(workspacePath, threadId);
    app.set((state) => {
        const promptDrafts = new Map(state.promptDrafts).set(target, draft.text);
        const contextDrafts = new Map(state.contextDrafts);
        const toolDrafts = new Map(state.toolDrafts);

        if (draft.disabledTools?.length) {
            toolDrafts.set(target, draft.disabledTools);

            if (toolDrafts.get(source) === draft.disabledTools) {
                toolDrafts.delete(source);
            }
        }

        if (promptDrafts.get(source) === draft.text) {
            promptDrafts.delete(source);
        }

        if (draft.context) {
            contextDrafts.set(target, draft.context);

            if (contextDrafts.get(source) === draft.context) {
                contextDrafts.delete(source);
            }
        }

        return { promptDrafts, contextDrafts, toolDrafts };
    });
}

export function beginComposerSubmission(app: AppController, scope: string): symbol | undefined {
    if (app.state.composerSubmissions.has(scope)) {
        return undefined;
    }

    const request = Symbol(scope);
    app.set((state) => ({ composerSubmissions: new Map(state.composerSubmissions).set(scope, request) }));

    return request;
}

export function finishComposerSubmission(app: AppController, scope: string, request: symbol): void {
    app.set((state) => {
        const composerSubmissions = new Map(state.composerSubmissions);

        if (composerSubmissions.get(scope) === request) {
            composerSubmissions.delete(scope);
        }

        return { composerSubmissions };
    });
}

export function beginContextCollection(app: AppController, scope: string): symbol | undefined {
    if (app.state.contextCollections.has(scope)) {
        return undefined;
    }

    const request = Symbol(scope);
    app.set((state) => ({ contextCollections: new Map(state.contextCollections).set(scope, request) }));

    return request;
}

export function finishContextCollection(app: AppController, scope: string, request: symbol): void {
    app.set((state) => {
        const contextCollections = new Map(state.contextCollections);

        if (contextCollections.get(scope) === request) {
            contextCollections.delete(scope);
        }

        return { contextCollections };
    });
}

function contextBytes(files: readonly { bytes: number }[]): number {
    return files.reduce((total, file) => total + file.bytes, 0);
}

export function removeContextSelection(
    snapshot: FileContextSnapshot,
    selection: string,
): FileContextSnapshot | undefined {
    const separator = isWindowsWorkspace(snapshot.workspacePath) ? '\\' : '/';
    const contains = (path: string): boolean =>
        selection === '.' || path === selection || path.startsWith(`${selection}${separator}`);
    const files = snapshot.files.filter((file) => !contains(file.path));

    if (!files.length && !snapshot.attachments?.length && !snapshot.images?.length) {
        return undefined;
    }

    return {
        ...snapshot,
        selections: snapshot.selections.filter((path) => !contains(path)),
        files,
        excluded: snapshot.excluded.filter((entry) => !contains(entry.path)),
        bytes: contextBytes(files) + contextBytes(snapshot.attachments ?? []),
    };
}

export function withAttachments(snapshot: FileContextSnapshot, attachments: ChatAttachment[]): FileContextSnapshot {
    const bytes = contextBytes(snapshot.files) + contextBytes(attachments);

    if (
        snapshot.files.length + attachments.length + (snapshot.images?.length ?? 0) > FILE_CONTEXT_LIMITS.files ||
        bytes > FILE_CONTEXT_LIMITS.totalBytes
    ) {
        throw new Error('Chat context is limited to 100 files and 1 MiB in total.');
    }

    const { attachments: _previous, ...context } = snapshot;

    return { ...context, ...(attachments.length ? { attachments } : {}), bytes };
}

export function removeChatImage(snapshot: FileContextSnapshot, index: number): FileContextSnapshot | undefined {
    const { images, ...context } = snapshot;
    const remaining = images?.filter((_, item) => item !== index) ?? [];

    if (remaining.length) {
        return { ...context, images: remaining };
    }

    return context.files.length || context.attachments?.length ? context : undefined;
}

export async function readChatAttachments(
    files: readonly File[],
    snapshot: FileContextSnapshot,
): Promise<FileContextSnapshot> {
    const existing = snapshot.attachments ?? [];
    const existingImages = snapshot.images ?? [];
    const imageFiles = files.filter((file) => isImageMediaType(file.type));
    const textFiles = files.filter((file) => !isImageMediaType(file.type));

    if (
        snapshot.files.length + existing.length + existingImages.length + files.length > FILE_CONTEXT_LIMITS.files ||
        snapshot.bytes + textFiles.reduce((total, file) => total + file.size, 0) > FILE_CONTEXT_LIMITS.totalBytes
    ) {
        throw new Error('Chat context is limited to 100 files and 1 MiB in total.');
    }

    const imageBytes = existingImages.reduce((total, image) => {
        const base64 = image.data.slice(image.data.indexOf(',') + 1);

        return total + (base64.length / 4) * 3 - (base64.endsWith('==') ? 2 : Number(base64.endsWith('=')));
    }, 0);

    if (imageBytes + imageFiles.reduce((total, file) => total + file.size, 0) > IMAGE_CONTEXT_LIMIT) {
        throw new Error('Images are limited to 5 MiB in total.');
    }

    const attachments = await Promise.all(
        textFiles.map(async (file): Promise<ChatAttachment> => {
            if (file.size > FILE_CONTEXT_LIMITS.fileBytes) {
                throw new Error(`${file.name} exceeds the 256 KiB per-file limit.`);
            }

            try {
                const bytes = new Uint8Array(await file.arrayBuffer());

                if (bytes.includes(0)) {
                    throw new Error('Binary content');
                }

                return {
                    name: file.name,
                    bytes: bytes.length,
                    content: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
                };
            } catch {
                throw new Error(`Could not read ${file.name} as UTF-8 text.`);
            }
        }),
    );
    const images = await Promise.all(
        imageFiles.map(async (file): Promise<ChatImage> => {
            const mediaType = file.type;

            if (!isImageMediaType(mediaType) || !file.size) {
                throw new Error(`Could not read ${file.name} as an image.`);
            }

            const data = await new Promise<string>((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () =>
                    typeof reader.result === 'string'
                        ? resolve(reader.result)
                        : reject(new Error('Invalid image data'));
                reader.onerror = () => reject(new Error(`Could not read ${file.name} as an image.`));
                reader.readAsDataURL(file);
            });
            const start = data.indexOf(',') + 1;
            const header = Uint8Array.from(atob(data.slice(start, start + 16)), (byte) => byte.charCodeAt(0));

            if (!matchesImageSignature(mediaType, header)) {
                throw new Error(`${file.name} does not match its declared image format.`);
            }

            return { filename: file.name, mediaType, data };
        }),
    );
    const context = withAttachments(snapshot, [...existing, ...attachments]);

    return images.length ? { ...context, images: [...existingImages, ...images] } : context;
}
