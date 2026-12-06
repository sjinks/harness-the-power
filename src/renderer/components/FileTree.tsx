import { useCallback, useEffect, useState } from 'react';
import type { FileEntryInfo } from '../../shared/protocol';
import { type FileCommand, type FileTarget, runFileCommand, treePath } from '../lib/file-commands';
import { errorMessage } from '../lib/format';
import { workspaceName } from '../state/app';
import type { AppController } from '../state/controller';
import { useStore } from '../state/store';
import { ContextMenu, type ContextMenuAnchor, Dropdown, DropdownItem, Icon } from './ui';

const ACTIONS: { id: FileCommand; label: string; icon: string }[] = [
    { id: 'new-file', label: 'New File', icon: 'file-plus' },
    { id: 'new-folder', label: 'New Folder', icon: 'folder-plus' },
    { id: 'rename', label: 'Rename', icon: 'edit' },
    { id: 'delete', label: 'Delete', icon: 'delete' },
    { id: 'copy-full-path', label: 'Copy Full Path', icon: 'copy' },
    { id: 'copy-relative-path', label: 'Copy Relative Path', icon: 'copy' },
];

type OpenMenu = (target: FileTarget, anchor: ContextMenuAnchor) => void;

function pointerMenu(event: React.MouseEvent<HTMLElement>, target: FileTarget, open: OpenMenu): void {
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.focus();
    const bounds = event.currentTarget.getBoundingClientRect();
    open(target, { x: event.clientX || bounds.left, y: event.clientY || bounds.bottom, target: event.currentTarget });
}

function keyboardMenu(event: React.KeyboardEvent<HTMLElement>, target: FileTarget, open: OpenMenu): boolean {
    if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) {
        return false;
    }
    event.preventDefault();
    event.stopPropagation();
    const bounds = event.currentTarget.getBoundingClientRect();
    open(target, { x: bounds.left, y: bounds.bottom, target: event.currentTarget });
    return true;
}

function perform(app: AppController, target: FileTarget, command: FileCommand): void {
    void runFileCommand(app, target, command).catch((error: unknown) => app.fail(error, 'File operation'));
}

function entryIcon(entry: FileEntryInfo): string {
    return /\.(ts|tsx|js|jsx|mjs|json|css|scss|html|py|go|rs|sh|yml|yaml|toml|md)$/i.test(entry.name)
        ? 'file-code'
        : 'file';
}

function Directory({
    app,
    path,
    workspacePath,
    name,
    depth,
    openMenu,
}: {
    readonly app: AppController;
    readonly path: string;
    readonly workspacePath: string;
    readonly name: string;
    readonly depth: number;
    readonly openMenu: OpenMenu;
}): React.ReactNode {
    const [open, setOpen] = useState(depth === 0);
    const [entries, setEntries] = useState<FileEntryInfo[] | null>(null);
    const [error, setError] = useState<string>();
    const revision = useStore(app.store).fileRevision;
    useEffect(() => {
        if (!open) {
            return undefined;
        }
        let cancelled = false;
        void app.api
            .listDirectory(path)
            .then((loaded) => {
                if (!cancelled) {
                    setEntries(loaded);
                    setError(undefined);
                }
            })
            .catch((cause: unknown) => {
                if (!cancelled) {
                    setError(errorMessage(cause));
                }
            });
        return (): void => {
            cancelled = true;
        };
    }, [app, path, open, revision]);
    const padding = { paddingInlineStart: 8 + depth * 12 };
    const target: FileTarget = { path, workspacePath, type: 'directory' };
    return (
        <div>
            <div
                role="treeitem"
                aria-expanded={open}
                tabIndex={0}
                className="htp-filerow htp-filerow--entry"
                style={padding}
                onContextMenu={(event) => pointerMenu(event, target, openMenu)}
                onClick={(event) => {
                    if (event.target instanceof Element && event.target.closest('button')) {
                        return;
                    }
                    setOpen((current) => !current);
                }}
                onKeyDown={(event) => {
                    if (
                        !keyboardMenu(event, target, openMenu) &&
                        event.target === event.currentTarget &&
                        event.key === 'Enter'
                    ) {
                        setOpen((current) => !current);
                    }
                }}
            >
                <Icon name={open ? 'chevron-down' : 'chevron-right'} size={12} className="htp-text-muted" />
                <Icon name={open ? 'folder-open' : 'folder'} size={15} />
                <span className="htp-filerow__name">{name}</span>
                <span className="htp-filerow__spacer" />
                <Dropdown
                    align="end"
                    className="htp-filerow__menu"
                    label={<Icon name="plus" size={14} />}
                    triggerClass="htp-icon-button"
                    triggerTitle="New…"
                >
                    {(close) =>
                        ACTIONS.slice(0, 2).map((action) => (
                            <DropdownItem
                                key={action.id}
                                icon={action.icon}
                                onSelect={() => {
                                    close();
                                    perform(app, target, action.id);
                                }}
                            >
                                {action.label}
                            </DropdownItem>
                        ))
                    }
                </Dropdown>
            </div>
            {open && error && (
                <div className="htp-panel__note" style={padding}>
                    {error}
                </div>
            )}
            {open &&
                entries?.map((entry) => {
                    const entryPath = treePath(path, entry.name);
                    if (entry.type === 'directory') {
                        return (
                            <Directory
                                key={entry.name}
                                app={app}
                                path={entryPath}
                                workspacePath={workspacePath}
                                name={entry.name}
                                depth={depth + 1}
                                openMenu={openMenu}
                            />
                        );
                    }
                    const file: FileTarget = { path: entryPath, workspacePath, type: 'file' };
                    return (
                        <button
                            key={entry.name}
                            type="button"
                            role="treeitem"
                            className="htp-filerow htp-filerow--entry"
                            style={{ paddingInlineStart: 22 + depth * 12 }}
                            title={entryPath}
                            onContextMenu={(event) => pointerMenu(event, file, openMenu)}
                            onKeyDown={(event) => {
                                keyboardMenu(event, file, openMenu);
                            }}
                            onClick={() =>
                                void app.openFile(
                                    entryPath,
                                    workspacePath,
                                    entryPath.slice(
                                        workspacePath.endsWith('/') ? workspacePath.length : workspacePath.length + 1,
                                    ),
                                )
                            }
                        >
                            <Icon name={entryIcon(entry)} size={15} />
                            <span className="htp-filerow__name">{entry.name}</span>
                        </button>
                    );
                })}
        </div>
    );
}

export function FilesView({
    app,
    workspacePath,
}: {
    readonly app: AppController;
    readonly workspacePath?: string;
}): React.ReactNode {
    const [context, setContext] = useState<{ target: FileTarget; anchor: ContextMenuAnchor }>();
    const closeMenu = useCallback(() => setContext(undefined), []);
    const openMenu: OpenMenu = (target, anchor) => setContext({ target, anchor });
    if (!workspacePath) {
        return <p className="htp-panel__note">Open a workspace to browse its files.</p>;
    }
    const root: FileTarget = { path: workspacePath, workspacePath, type: 'directory' };
    const actions = ACTIONS.filter(
        (action) => context?.target.path !== workspacePath || (action.id !== 'rename' && action.id !== 'delete'),
    );
    return (
        <div className="htp-panel">
            <div
                className="htp-panel__list"
                role="tree"
                aria-label="Workspace files"
                tabIndex={0}
                onContextMenu={(event) => pointerMenu(event, root, openMenu)}
                onKeyDown={(event) => {
                    keyboardMenu(event, root, openMenu);
                }}
            >
                <Directory
                    app={app}
                    path={workspacePath}
                    workspacePath={workspacePath}
                    name={workspaceName(workspacePath)}
                    depth={0}
                    openMenu={openMenu}
                />
            </div>
            {context && (
                <ContextMenu
                    anchor={context.anchor}
                    label={`File actions for ${context.target.path}`}
                    onClose={closeMenu}
                >
                    {actions.map((action) => (
                        <DropdownItem
                            key={action.id}
                            icon={action.icon}
                            danger={action.id === 'delete'}
                            onSelect={() => {
                                closeMenu();
                                perform(app, context.target, action.id);
                            }}
                        >
                            {action.label}
                        </DropdownItem>
                    ))}
                </ContextMenu>
            )}
        </div>
    );
}
