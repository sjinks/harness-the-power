import { useEffect, useState } from 'react';
import type { FileEntryInfo, GitFileInfo } from '../../shared/protocol';
import { errorMessage } from '../lib/format';
import { type AppState, workspaceName } from '../state/app';
import type { AppController } from '../state/controller';
import { useStore } from '../state/store';
import { Dropdown, DropdownItem, Icon, IconButton } from './ui';

const STATUS_LETTERS: Record<GitFileInfo['status'], { letter: string; tone: string }> = {
    added: { letter: 'A', tone: 'green' },
    modified: { letter: 'M', tone: 'yellow' },
    deleted: { letter: 'D', tone: 'magenta' },
    renamed: { letter: 'R', tone: 'green' },
    untracked: { letter: 'U', tone: 'green' },
    conflicted: { letter: '!', tone: 'magenta' },
};

function FileRow({ file, onOpen }: { readonly file: GitFileInfo; readonly onOpen: () => void }): React.ReactNode {
    const status = STATUS_LETTERS[file.status];
    const cut = file.path.lastIndexOf('/');
    return (
        <button
            type="button"
            className="htp-filerow"
            title={`${file.path}${file.previousPath ? ` (was ${file.previousPath})` : ''}`}
            onClick={onOpen}
        >
            <span className={`htp-filerow__status cyber-text-${status.tone}`}>{status.letter}</span>
            <span className="htp-filerow__name">
                {cut >= 0 && <span className="htp-text-muted">{file.path.slice(0, cut + 1)}</span>}
                {file.path.slice(cut + 1)}
            </span>
            <span className="htp-filerow__spacer" />
            <span className="htp-filerow__stat cyber-text-green">+{file.additions}</span>
            <span className="htp-filerow__stat cyber-text-magenta">−{file.deletions}</span>
        </button>
    );
}

function ChangesView({
    app,
    state,
    workspacePath,
}: {
    readonly app: AppController;
    readonly state: AppState;
    readonly workspacePath?: string;
}): React.ReactNode {
    const [scope, setScope] = useState<'workspace' | 'session'>('workspace');
    const git = state.gitStatus;
    // Outside a Git repository only the session's own edits are known, so there is nothing to switch between.
    const isRepo = Boolean(git?.isRepo) && state.gitWorkspacePath === workspacePath;
    const listScope = isRepo ? scope : 'session';
    const files = listScope === 'workspace' && git ? git.files : state.sessionEdits;
    const open = (path: string, previousPath?: string): void => {
        if (workspacePath && isRepo) {
            void app.openDiff(workspacePath, path, previousPath);
        } else {
            void app.openFile(`${workspacePath ?? ''}/${path}`, workspacePath, path);
        }
    };
    return (
        <div className="htp-panel">
            <div className="htp-panel__head">
                {isRepo ? (
                    <div className="cyber-tabs cyber-tabs--pills htp-pills" role="tablist" aria-label="Changes scope">
                        {(['workspace', 'session'] as const).map((option) => (
                            <button
                                key={option}
                                type="button"
                                role="tab"
                                aria-selected={scope === option}
                                className={`cyber-tab cyber-tab--sm htp-pill ${scope === option ? 'htp-pill--active' : ''}`}
                                onClick={() => setScope(option)}
                            >
                                {option === 'workspace' ? 'Uncommitted' : 'This session'}
                            </button>
                        ))}
                    </div>
                ) : (
                    workspacePath && <span className="htp-panel__caption">Session changes</span>
                )}
                <IconButton icon="refresh" label="Refresh changes" onClick={() => void app.refreshGit(workspacePath)} />
            </div>
            {!workspacePath && <p className="htp-panel__note">Open a workspace to see its changes.</p>}
            {workspacePath && !isRepo && (
                <p className="htp-panel__note" title={git?.error}>
                    {git?.error
                        ? `Git is unavailable: ${git.error}`
                        : 'Not a Git repository, so only the files the agent edits in the open session are listed.'}
                </p>
            )}
            {workspacePath && isRepo && git?.error && <p className="htp-panel__note cyber-text-magenta">{git.error}</p>}
            <div className="htp-panel__list">
                {files.map((file) => (
                    <FileRow key={file.path} file={file} onOpen={() => open(file.path, file.previousPath)} />
                ))}
            </div>
            {workspacePath && files.length === 0 && (
                <p className="htp-panel__note">
                    {listScope === 'workspace'
                        ? 'No uncommitted changes.'
                        : 'The agent has not edited any files in this session.'}
                </p>
            )}
        </div>
    );
}

function entryIcon(entry: FileEntryInfo): string {
    if (entry.type === 'directory') {
        return 'folder';
    }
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
}: {
    readonly app: AppController;
    readonly path: string;
    readonly workspacePath: string;
    readonly name: string;
    readonly depth: number;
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
    return (
        <div>
            <div
                role="treeitem"
                aria-expanded={open}
                tabIndex={0}
                className="htp-filerow htp-filerow--entry"
                style={padding}
                onClick={() => setOpen((current) => !current)}
                onKeyDown={(event) => {
                    if (event.key === 'Enter') {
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
                    {(close) => [
                        <DropdownItem
                            key="file"
                            icon="file-plus"
                            onSelect={() => {
                                close();
                                void (async () => {
                                    const file = await app.askText({
                                        title: 'New file',
                                        label: 'File name',
                                        value: 'notes.md',
                                        confirmLabel: 'Create',
                                    });
                                    if (!file) {
                                        return;
                                    }
                                    try {
                                        await app.api.createEntry(`${path}/${file}`, 'file');
                                        app.filesChanged();
                                    } catch (cause) {
                                        app.fail(cause, 'Creating the file');
                                    }
                                })();
                            }}
                        >
                            New file
                        </DropdownItem>,
                        <DropdownItem
                            key="folder"
                            icon="folder-plus"
                            onSelect={() => {
                                close();
                                void (async () => {
                                    const folder = await app.askText({
                                        title: 'New folder',
                                        label: 'Folder name',
                                        confirmLabel: 'Create',
                                    });
                                    if (!folder) {
                                        return;
                                    }
                                    try {
                                        await app.api.createEntry(`${path}/${folder}`, 'directory');
                                        app.filesChanged();
                                    } catch (cause) {
                                        app.fail(cause, 'Creating the folder');
                                    }
                                })();
                            }}
                        >
                            New folder
                        </DropdownItem>,
                    ]}
                </Dropdown>
            </div>
            {open && error && (
                <div className="htp-panel__note" style={padding}>
                    {error}
                </div>
            )}
            {open &&
                entries?.map((entry) =>
                    entry.type === 'directory' ? (
                        <Directory
                            key={entry.name}
                            app={app}
                            path={`${path}/${entry.name}`}
                            workspacePath={workspacePath}
                            name={entry.name}
                            depth={depth + 1}
                        />
                    ) : (
                        <button
                            key={entry.name}
                            type="button"
                            role="treeitem"
                            className="htp-filerow htp-filerow--entry"
                            style={{ paddingInlineStart: 22 + depth * 12 }}
                            title={`${path}/${entry.name}`}
                            onClick={() =>
                                void app.openFile(
                                    `${path}/${entry.name}`,
                                    workspacePath,
                                    `${path}/${entry.name}`.slice(workspacePath.length + 1),
                                )
                            }
                        >
                            <Icon name={entryIcon(entry)} size={15} />
                            <span className="htp-filerow__name">{entry.name}</span>
                        </button>
                    ),
                )}
        </div>
    );
}

function FilesView({
    app,
    workspacePath,
}: {
    readonly app: AppController;
    readonly workspacePath?: string;
}): React.ReactNode {
    if (!workspacePath) {
        return <p className="htp-panel__note">Open a workspace to browse its files.</p>;
    }
    return (
        <div className="htp-panel">
            <div className="htp-panel__list" role="tree" aria-label="Workspace files">
                <Directory
                    app={app}
                    path={workspacePath}
                    workspacePath={workspacePath}
                    name={workspaceName(workspacePath)}
                    depth={0}
                />
            </div>
        </div>
    );
}

/** Secondary sidebar: the workspace's changes and file tree. */
export function SecondaryPanel({ app }: { readonly app: AppController }): React.ReactNode {
    const state = useStore(app.store);
    const [tab, setTab] = useState<'changes' | 'files'>('changes');
    const session = state.sessions.find((candidate) => candidate.id === state.activeSessionId);
    const workspacePath = session?.workspacePath ?? state.draft.workspacePath;
    const changeCount =
        tab === 'changes' && state.gitStatus?.isRepo ? state.gitStatus.files.length : state.sessionEdits.length;
    return (
        <aside className="htp-secondary" aria-label="Workspace panel">
            <div className="htp-secondary__tabs" role="tablist" aria-label="Views">
                {(['changes', 'files'] as const).map((option) => (
                    <button
                        key={option}
                        type="button"
                        role="tab"
                        aria-selected={tab === option}
                        className={`htp-vtab ${tab === option ? 'htp-vtab--active' : ''}`}
                        onClick={() => setTab(option)}
                    >
                        <Icon name={option === 'changes' ? 'git-pull' : 'folder'} size={14} />
                        {option === 'changes' ? 'Changes' : 'Files'}
                        {option === 'changes' && changeCount > 0 && (
                            <span className="htp-vtab__count">{changeCount}</span>
                        )}
                    </button>
                ))}
                <span className="htp-grow" />
                <IconButton
                    icon="x"
                    label="Hide panel (Ctrl+Alt+B)"
                    onClick={() => void app.menuAction('toggle-secondary')}
                />
            </div>
            <div className="htp-secondary__body">
                {tab === 'changes' ? (
                    <ChangesView app={app} state={state} workspacePath={workspacePath} />
                ) : (
                    <FilesView app={app} workspacePath={workspacePath} />
                )}
            </div>
        </aside>
    );
}
