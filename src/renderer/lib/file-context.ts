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

export function removeContextSelection(
    snapshot: FileContextSnapshot,
    selection: string,
): FileContextSnapshot | undefined {
    const contains = (path: string): boolean =>
        selection === '.' || path === selection || path.startsWith(`${selection}/`);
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
