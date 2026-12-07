import type { AppController } from '../state/controller';

export interface FileTarget {
    path: string;
    workspacePath: string;
    type: 'file' | 'directory';
}

export type FileCommand = 'new-file' | 'new-folder' | 'rename' | 'delete' | 'copy-full-path' | 'copy-relative-path';

function normalizedPath(path: string): string {
    // A backslash is a filename character on POSIX, but a separator in drive/UNC paths.
    const forward = path.startsWith('/') ? path : path.replaceAll('\\', '/');
    if (/^(?:[a-z]:)?\/$/i.test(forward)) {
        return forward;
    }
    let end = forward.length;
    while (end > 0 && forward[end - 1] === '/') {
        end -= 1;
    }
    return forward.slice(0, end);
}

export function treePath(parent: string, name: string): string {
    const root = normalizedPath(parent);
    return `${root.endsWith('/') ? root.slice(0, -1) : root}/${name}`;
}

export function relativeFilePath(root: string, path: string): string {
    root = normalizedPath(root);
    path = normalizedPath(path);
    return comparisonPath(path) === comparisonPath(root)
        ? '.'
        : path.slice(root.endsWith('/') ? root.length : root.length + 1);
}

function comparisonPath(path: string): string {
    const normalized = normalizedPath(path);
    const windows = /^[a-z]:\//i.test(normalized) || normalized.startsWith('//');
    return windows ? normalized.toLowerCase() : normalized;
}

function containsPath(root: string, path: string): boolean {
    root = comparisonPath(root);
    path = comparisonPath(path);
    return path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`);
}

function requireMovableEntry(app: AppController, path: string): void {
    if (app.state.workspaces.some((workspace) => containsPath(path, workspace.path))) {
        throw new Error('Close open workspaces inside this entry before renaming or deleting it.');
    }
}

function refreshAfterMutation(app: AppController, workspacePath: string): void {
    app.filesChanged();
    app.scheduleGitRefresh(workspacePath);
}

function validName(value: string): string {
    const name = value.trim();
    let hasControl = false;
    for (const character of name) {
        const code = character.codePointAt(0)!;
        if (code < 32 || code === 127) {
            hasControl = true;
            break;
        }
    }
    if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || hasControl) {
        throw new Error('Enter a single file or folder name without path separators or control characters.');
    }
    return name;
}

/** File tree actions share prompts and preserve editor identity when paths change. */
export async function runFileCommand(app: AppController, target: FileTarget, command: FileCommand): Promise<void> {
    const path = normalizedPath(target.path);
    const workspacePath = normalizedPath(target.workspacePath);
    const { type } = target;
    if (!containsPath(workspacePath, path)) {
        throw new Error('The selected entry is outside this workspace.');
    }
    if (command === 'copy-full-path' || command === 'copy-relative-path') {
        const text = command === 'copy-full-path' ? path : relativeFilePath(workspacePath, path);
        await (window.htp ? window.htp.copyText(text) : navigator.clipboard.writeText(text));
        app.toast('success', 'Path copied', text);
        return;
    }
    const parent = path.slice(0, path.lastIndexOf('/')) || '/';
    if (command === 'new-file' || command === 'new-folder') {
        const directory = type === 'directory' ? path : parent;
        const folder = command === 'new-folder';
        const answer = await app.askText({
            title: folder ? 'New folder' : 'New file',
            label: folder ? 'Folder name' : 'File name',
            confirmLabel: 'Create',
        });
        if (answer === undefined) {
            return;
        }
        const destination = treePath(directory, validName(answer));
        await app.api.createEntry(destination, folder ? 'directory' : 'file');
        refreshAfterMutation(app, workspacePath);
        return;
    }
    if (comparisonPath(path) === comparisonPath(workspacePath)) {
        throw new Error('The workspace root cannot be renamed or deleted from the Files view.');
    }
    requireMovableEntry(app, path);
    if (command === 'rename') {
        const answer = await app.askText({
            title: 'Rename entry',
            label: 'New name',
            value: path.slice(path.lastIndexOf('/') + 1),
            confirmLabel: 'Rename',
        });
        if (answer === undefined) {
            return;
        }
        const destination = treePath(parent, validName(answer));
        if (destination === path) {
            return;
        }
        requireMovableEntry(app, path);
        await app.api.renameEntry(path, destination);
        app.set((state) => ({
            tabs: state.tabs.map((tab) => {
                if (!tab.path || !containsPath(path, tab.path)) {
                    return tab;
                }
                const next = destination + normalizedPath(tab.path).slice(path.length);
                return {
                    ...tab,
                    path: next,
                    relativePath: relativeFilePath(tab.workspacePath ?? workspacePath, next),
                    title: tab.kind === 'file' ? next.slice(next.lastIndexOf('/') + 1) : tab.title,
                };
            }),
        }));
        refreshAfterMutation(app, workspacePath);
        return;
    }
    const confirmed = await app.confirm({
        title: type === 'directory' ? 'Delete folder and all contents?' : 'Delete file?',
        message: `Permanently delete ${path}${type === 'directory' ? ' and everything inside it' : ''}? Open editors for this entry will close, including any unsaved changes. This cannot be undone.`,
        confirmLabel: 'Delete',
        cancelLabel: 'Cancel',
        danger: true,
    });
    if (!confirmed) {
        return;
    }
    requireMovableEntry(app, path);
    await app.api.deleteEntry(path);
    for (const tab of app.state.tabs.filter((tab) => tab.path && containsPath(path, tab.path))) {
        app.closeTab(tab.id);
    }
    refreshAfterMutation(app, workspacePath);
}
