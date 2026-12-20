import type { FileContextSnapshot } from '../../shared/file-context';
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

export function removeContextSelection(
    snapshot: FileContextSnapshot,
    selection: string,
): FileContextSnapshot | undefined {
    const separator = isWindowsWorkspace(snapshot.workspacePath) ? '\\' : '/';
    const contains = (path: string): boolean =>
        selection === '.' || path === selection || path.startsWith(`${selection}${separator}`);
    const files = snapshot.files.filter((file) => !contains(file.path));
    if (!files.length) {
        return undefined;
    }
    return {
        ...snapshot,
        selections: snapshot.selections.filter((path) => !contains(path)),
        files,
        excluded: snapshot.excluded.filter((entry) => !contains(entry.path)),
        bytes: files.reduce((total, file) => total + file.bytes, 0),
    };
}
