import { useState } from 'react';
import type { GitFileInfo } from '../../shared/protocol';
import type { AppState } from '../state/app';
import type { AppController } from '../state/controller';
import { useStore } from '../state/store';
import { FilesView } from './FileTree';
import { Icon, IconButton } from './ui';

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
    const previous = file.previousPath ? ` (was ${file.previousPath})` : '';

    return (
        <button type="button" className="htp-filerow" title={`${file.path}${previous}`} onClick={onOpen}>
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
                {workspacePath && (
                    <IconButton
                        icon="refresh"
                        label="Refresh changes"
                        onClick={() => {
                            void app.refreshGit(workspacePath);
                        }}
                    />
                )}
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
                    onClick={() => {
                        void app.menuAction('toggle-secondary');
                    }}
                />
            </div>
            <div className="htp-secondary__body">
                {tab === 'changes' ? (
                    <ChangesView app={app} state={state} workspacePath={workspacePath} />
                ) : (
                    <FilesView key={workspacePath ?? 'quick'} app={app} workspacePath={workspacePath} />
                )}
            </div>
        </aside>
    );
}
