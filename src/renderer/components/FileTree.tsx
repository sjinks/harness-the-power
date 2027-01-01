import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FileEntryInfo } from '../../shared/protocol';
import {
    type FileCommand,
    type FileTarget,
    relativeFilePath,
    renameFileEntry,
    runFileCommand,
    treePath,
} from '../lib/file-commands';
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
type FinishRename = (focusPath?: string) => void;

function InlineRename({
    app,
    target,
    name,
    finish,
}: {
    readonly app: AppController;
    readonly target: FileTarget;
    readonly name: string;
    readonly finish: FinishRename;
}): React.ReactNode {
    const input = useRef<HTMLInputElement>(null);
    const saving = useRef(false);
    const [pending, setPending] = useState(false);
    const [value, setValue] = useState(name);
    const [error, setError] = useState<string>();
    useLayoutEffect(() => {
        const end = target.type === 'file' ? name.lastIndexOf('.') : -1;
        input.current?.focus();
        input.current?.setSelectionRange(0, end > 0 ? end : name.length);
    }, [name, target.type]);

    const submit = async (): Promise<void> => {
        if (saving.current) {
            return;
        }

        saving.current = true;
        setPending(true);

        try {
            const path = await renameFileEntry(app, target, value);
            finish(document.activeElement === input.current ? path : undefined);
        } catch (cause) {
            // A rejected rename leaves the editor available for correction.
            // eslint-disable-next-line require-atomic-updates
            saving.current = false;
            setPending(false);
            setError(errorMessage(cause));
        }
    };

    return (
        <span className="htp-filerow__rename">
            <input
                ref={input}
                aria-label={`Rename ${name}`}
                aria-invalid={error !== undefined}
                className="cyber-input cyber-input--sm"
                value={value}
                readOnly={pending}
                onClick={(event) => event.stopPropagation()}
                onContextMenu={(event) => event.stopPropagation()}
                onChange={(event) => {
                    setValue(event.currentTarget.value);
                    setError(undefined);
                }}
                onBlur={() => {
                    if (!saving.current) {
                        finish();
                    }
                }}
                onKeyDown={(event) => {
                    if (event.key !== 'Enter' && event.key !== 'Escape') {
                        return;
                    }

                    event.stopPropagation();

                    if (event.nativeEvent.isComposing) {
                        return;
                    }

                    event.preventDefault();

                    if (saving.current) {
                        return;
                    }

                    if (event.key === 'Escape') {
                        finish(target.path);
                    } else {
                        void submit();
                    }
                }}
            />
            {error && (
                <span role="alert" className="htp-filerow__rename-error">
                    {error}
                </span>
            )}
        </span>
    );
}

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
    return /\.(ts|tsx|js|jsx|mjs|json|css|scss|html|py|go|rs|sh|yml|yaml|toml|md)$/u.test(entry.name.toLowerCase())
        ? 'file-code'
        : 'file';
}

function treeIndent(depth: number): { paddingInlineStart: number } {
    return { paddingInlineStart: 8 + depth * 12 };
}

function Directory({
    app,
    path,
    workspacePath,
    name,
    depth,
    openMenu,
    renameTarget,
    finishRename,
}: {
    readonly app: AppController;
    readonly path: string;
    readonly workspacePath: string;
    readonly name: string;
    readonly depth: number;
    readonly openMenu: OpenMenu;
    readonly renameTarget?: FileTarget;
    readonly finishRename: FinishRename;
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
    const padding = treeIndent(depth);
    const childPadding = treeIndent(depth + 1);
    const target: FileTarget = { path, workspacePath, type: 'directory' };
    const renaming = renameTarget?.path === path;

    return (
        <div>
            <div
                role="treeitem"
                aria-expanded={open}
                tabIndex={0}
                data-file-path={path}
                className="htp-filerow htp-filerow--entry"
                style={padding}
                onContextMenu={(event) => pointerMenu(event, target, openMenu)}
                onClick={(event) => {
                    if (renaming || (event.target instanceof Element && event.target.closest('button'))) {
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
                <Icon
                    name={open ? 'chevron-down' : 'chevron-right'}
                    size={12}
                    className="htp-text-muted htp-filerow__disclosure"
                />
                <Icon name={open ? 'folder-open' : 'folder'} size={15} />
                {renaming ? (
                    <InlineRename app={app} target={renameTarget} name={name} finish={finishRename} />
                ) : (
                    <span className="htp-filerow__name">{name}</span>
                )}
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
                                renameTarget={renameTarget}
                                finishRename={finishRename}
                            />
                        );
                    }

                    const file: FileTarget = { path: entryPath, workspacePath, type: 'file' };

                    if (renameTarget?.path === entryPath) {
                        return (
                            <div
                                key={entry.name}
                                role="treeitem"
                                className="htp-filerow htp-filerow--entry"
                                style={childPadding}
                            >
                                <span className="htp-filerow__disclosure" aria-hidden="true" />
                                <Icon name={entryIcon(entry)} size={15} />
                                <InlineRename app={app} target={renameTarget} name={entry.name} finish={finishRename} />
                            </div>
                        );
                    }

                    return (
                        <button
                            key={entry.name}
                            type="button"
                            role="treeitem"
                            data-file-path={entryPath}
                            className="htp-filerow htp-filerow--entry"
                            style={childPadding}
                            title={entryPath}
                            onContextMenu={(event) => pointerMenu(event, file, openMenu)}
                            onKeyDown={(event) => {
                                keyboardMenu(event, file, openMenu);
                            }}
                            onClick={() => {
                                void app.openFile(entryPath, workspacePath, relativeFilePath(workspacePath, entryPath));
                            }}
                        >
                            <span className="htp-filerow__disclosure" aria-hidden="true" />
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
    const [renameTarget, setRenameTarget] = useState<FileTarget>();
    const [focusRequest, setFocusRequest] = useState<{ path: string }>();
    const tree = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const root = tree.current;

        if (!root || !focusRequest) {
            return undefined;
        }

        const focus = (): boolean => {
            const row = [...root.querySelectorAll<HTMLElement>('[data-file-path]')].find(
                (entry) => entry.dataset.filePath === focusRequest.path,
            );

            if (!row) {
                return false;
            }

            row.focus();

            return true;
        };

        if (focus()) {
            return undefined;
        }

        const observer = new MutationObserver(() => {
            if (focus()) {
                observer.disconnect();
            }
        });

        observer.observe(root, { childList: true, subtree: true });

        return () => observer.disconnect();
    }, [focusRequest]);

    const finishRename: FinishRename = (path) => {
        setRenameTarget(undefined);
        setFocusRequest(path ? { path } : undefined);
    };
    const startRename = (target: FileTarget): void => {
        if (!renameTarget && target.path !== workspacePath) {
            setFocusRequest(undefined);
            setRenameTarget(target);
        }
    };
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
        <div
            ref={tree}
            className="htp-panel htp-panel--files"
            role="tree"
            aria-label="Workspace files"
            tabIndex={0}
            onContextMenu={(event) => pointerMenu(event, root, openMenu)}
            onKeyDown={(event) => {
                if (event.key === 'F2' && event.target instanceof HTMLElement) {
                    const path = event.target.dataset.filePath;

                    if (path && path !== workspacePath) {
                        event.preventDefault();
                        event.stopPropagation();
                        startRename({
                            path,
                            workspacePath,
                            type: event.target.hasAttribute('aria-expanded') ? 'directory' : 'file',
                        });
                    }

                    return;
                }

                keyboardMenu(event, root, openMenu);
            }}
        >
            <div className="htp-panel__list">
                <Directory
                    app={app}
                    path={workspacePath}
                    workspacePath={workspacePath}
                    name={workspaceName(workspacePath)}
                    depth={0}
                    openMenu={openMenu}
                    renameTarget={renameTarget?.workspacePath === workspacePath ? renameTarget : undefined}
                    finishRename={finishRename}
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

                                if (action.id === 'rename') {
                                    startRename(context.target);
                                } else {
                                    perform(app, context.target, action.id);
                                }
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
