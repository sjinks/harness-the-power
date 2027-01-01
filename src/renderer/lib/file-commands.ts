import type { FileMutationTab } from '../../shared/file-mutations';
import type { AppController } from '../state/controller';

function mutationTabs(app: AppController): FileMutationTab[] {
    return app.state.tabs.flatMap((tab) =>
        (tab.kind === 'file' || tab.kind === 'diff') && tab.path
            ? [{ id: tab.id, path: tab.path, workspacePath: tab.workspacePath }]
            : [],
    );
}

export interface FileTarget {
    path: string;
    workspacePath: string;
    type: 'file' | 'directory';
}

export type FileCommand = 'new-file' | 'new-folder' | 'rename' | 'delete' | 'copy-full-path' | 'copy-relative-path';

function windowsPath(path: string): boolean {
    return /^[a-zA-Z]:/u.test(path) || path.startsWith('\\\\') || path.startsWith('//');
}

function normalizedPath(path: string, windows = windowsPath(path)): string {
    // Use the workspace's path flavour: POSIX backslashes are filename characters,
    // and a repeated leading slash in a POSIX tab is not a Windows UNC root.
    const forward = windows ? path.replaceAll('\\', '/') : path;
    const unc = windows ? /^\/\/([^/]+)\/+([^/]+)\/*/u.exec(forward) : null;
    const drive = windows ? /^([a-zA-Z]:)\/+/u.exec(forward) : null;
    let root = '';
    let rest = forward;

    if (unc) {
        root = `//${unc[1]}/${unc[2]}/`;
        rest = forward.slice(unc[0].length);
    } else if (drive) {
        root = `${drive[1]}/`;
        rest = forward.slice(drive[0].length);
    } else if (forward.startsWith('/')) {
        root = '/';
    }

    const segments: string[] = [];

    for (const segment of rest.split('/')) {
        if (!segment || segment === '.') {
            continue;
        }

        if (segment === '..') {
            if (segments.length > 0 && segments.at(-1) !== '..') {
                segments.pop();
            } else if (!root) {
                segments.push(segment);
            }
        } else {
            segments.push(segment);
        }
    }

    return root + segments.join('/') || '.';
}

export function treePath(parent: string, name: string): string {
    const root = normalizedPath(parent);

    return `${root.endsWith('/') ? root.slice(0, -1) : root}/${name}`;
}

function comparisonPath(path: string): string {
    const normalized = normalizedPath(path);
    const windows = /^[a-zA-Z]:\//u.test(normalized) || normalized.startsWith('//');

    return windows ? normalized.toLowerCase() : normalized;
}

export function relativeFilePath(root: string, path: string): string {
    const windows = windowsPath(root);
    root = normalizedPath(root, windows);
    path = normalizedPath(path, windows);

    if (comparisonPath(path) === comparisonPath(root)) {
        return '.';
    }

    return path.slice(root.endsWith('/') ? root.length : root.length + 1);
}

function containsPath(root: string, path: string): boolean {
    path = normalizedPath(path, windowsPath(root));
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

/** Rename from either an inline editor or a text dialog, then reconcile open editors. */
export async function renameFileEntry(app: AppController, target: FileTarget, name: string): Promise<string> {
    const windows = windowsPath(target.workspacePath);
    const path = normalizedPath(target.path, windows);
    const workspacePath = normalizedPath(target.workspacePath, windows);

    if (!containsPath(workspacePath, path) || comparisonPath(path) === comparisonPath(workspacePath)) {
        throw new Error('Select a file or folder inside the workspace to rename.');
    }

    const parent = path.slice(0, path.lastIndexOf('/')) || '/';
    const destination = treePath(parent, validName(name));

    if (destination === path) {
        return path;
    }

    requireMovableEntry(app, path);
    await app.runFileMutation(async () => {
        const result = await app.api.renameEntry(path, destination, mutationTabs(app));
        const updates = result?.affectedTabs;
        app.set((state) => ({
            tabs: state.tabs.map((tab) => {
                const update = updates?.find((entry) => entry.id === tab.id && entry.previousPath === tab.path);

                // Older runtimes only acknowledge the mutation; retain lexical reconciliation for them.
                if (updates && !update?.path) {
                    return tab;
                }

                if (!updates && (!tab.path || !containsPath(path, tab.path))) {
                    return tab;
                }

                const next = update?.path ?? destination + normalizedPath(tab.path!, windows).slice(path.length);

                return {
                    ...tab,
                    path: next,
                    relativePath: update?.relativePath ?? relativeFilePath(tab.workspacePath ?? workspacePath, next),
                    title: tab.kind === 'file' ? next.slice(next.lastIndexOf('/') + 1) : tab.title,
                };
            }),
        }));
        refreshAfterMutation(app, workspacePath);
    });

    return destination;
}

/** File tree actions share prompts and preserve editor identity when paths change. */
export async function runFileCommand(app: AppController, target: FileTarget, command: FileCommand): Promise<void> {
    const windows = windowsPath(target.workspacePath);
    const path = normalizedPath(target.path, windows);
    const workspacePath = normalizedPath(target.workspacePath, windows);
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
        const generation = app.fileMutationGeneration;
        const answer = await app.askText({
            title: folder ? 'New folder' : 'New file',
            label: folder ? 'Folder name' : 'File name',
            confirmLabel: 'Create',
        });

        if (answer === undefined) {
            return;
        }

        const destination = treePath(directory, validName(answer));
        await app.runFileCreation(generation, async () => {
            await app.api.createEntry(destination, folder ? 'directory' : 'file', undefined, false);
            refreshAfterMutation(app, workspacePath);
        });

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

        await renameFileEntry(app, target, answer);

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
    await app.runFileMutation(async () => {
        const result = await app.api.deleteEntry(path, mutationTabs(app));
        const updates = result?.affectedTabs;
        const affectedTabs = app.state.tabs.filter((tab) => {
            if (updates) {
                return updates.some((entry) => entry.id === tab.id && entry.previousPath === tab.path);
            }

            return tab.path && containsPath(path, tab.path);
        });

        for (const tab of affectedTabs) {
            app.closeTab(tab.id);
        }

        refreshAfterMutation(app, workspacePath);
    });
}
