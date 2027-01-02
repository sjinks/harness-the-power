import { type RefObject, useMemo, useRef, useState } from 'react';
import type { SessionSummary, WorkspaceInfo } from '../../shared/protocol';
import { relativeTime } from '../lib/format';
import { sessionGroups } from '../lib/session-groups';
import { type AppState, type SessionAction, workspaceName } from '../state/app';
import type { AppController } from '../state/controller';
import { useStore } from '../state/store';
import { sessionActionLabel } from './session-action-label';
import { Dropdown, DropdownDivider, DropdownItem, Icon, IconButton, Spinner } from './ui';

function StatusIcon({ session }: { readonly session: SessionSummary }): React.ReactNode {
    if (session.status === 'running') {
        return <Spinner size={13} />;
    }

    return (
        <Icon
            name={session.status === 'needs-input' ? 'help' : 'message'}
            size={15}
            className={session.status === 'needs-input' ? 'cyber-text-yellow' : 'htp-text-muted'}
        />
    );
}

function SessionRow({
    app,
    session,
    active,
    action,
    actionFocus,
}: {
    readonly app: AppController;
    readonly session: SessionSummary;
    readonly active: boolean;
    readonly action?: SessionAction;
    readonly actionFocus: RefObject<HTMLInputElement | null>;
}): React.ReactNode {
    const row = useRef<HTMLDivElement>(null);

    async function confirmDelete(): Promise<void> {
        if (app.state.sessionActions.has(session.id)) {
            return;
        }

        const yes = await app.confirm({
            title: 'Delete the session',
            message: `Delete the session "${session.title}"? Its conversation is removed for good.`,
            confirmLabel: 'Delete',
            danger: true,
        });
        const deleting = yes && !app.state.sessionActions.has(session.id);

        // Once the dialog is gone, restore focus only if nothing else has claimed it.
        if (app.state.dialogs.length === 0 && document.activeElement === document.body) {
            const focusTarget = deleting ? actionFocus.current : row.current;
            focusTarget?.focus();
        }

        if (deleting) {
            await app.deleteSession(session.id);
        }
    }

    return (
        <div
            ref={row}
            role="treeitem"
            aria-selected={active}
            tabIndex={0}
            className={`htp-session ${active ? 'htp-session--active' : ''} ${session.done ? 'htp-session--done' : ''}`}
            onClick={() => app.selectSession(session.id)}
            onKeyDown={(event) => {
                if (event.key === 'Enter') {
                    app.selectSession(session.id);
                }
            }}
        >
            {action ? <Spinner size={13} /> : <StatusIcon session={session} />}
            <span className="htp-session__title" title={session.title}>
                {session.title}
            </span>
            {action ? (
                <span className="htp-session__time" role="status">
                    {sessionActionLabel[action]}
                </span>
            ) : (
                <span className="htp-session__time" title={new Date(session.updatedAt).toLocaleString()}>
                    {relativeTime(session.updatedAt, undefined, 'short')}
                </span>
            )}
            {!action && (
                <Dropdown
                    align="end"
                    className="htp-session__menu"
                    label={<Icon name="menu-dots" size={15} />}
                    triggerClass="htp-icon-button"
                    triggerTitle="Session actions"
                >
                    {(close) => [
                        <DropdownItem
                            key="rename"
                            icon="edit"
                            onSelect={() => {
                                close();

                                if (app.state.sessionActions.has(session.id)) {
                                    return;
                                }

                                void (async () => {
                                    const title = await app.askText({
                                        title: 'Rename the session',
                                        label: 'Session title',
                                        value: session.title,
                                        confirmLabel: 'Rename',
                                    });

                                    if (title && !app.state.sessionActions.has(session.id)) {
                                        await app.renameSession(session.id, title);
                                    }
                                })();
                            }}
                        >
                            Rename
                        </DropdownItem>,
                        <DropdownItem
                            key="done"
                            icon={session.done ? 'undo' : 'check'}
                            onSelect={() => {
                                // The filter stays mounted even when the row moves to a different group.
                                close(actionFocus.current);
                                void app.setSessionDone(session.id, !session.done);
                            }}
                        >
                            {session.done ? 'Move back to chats' : 'Mark as done'}
                        </DropdownItem>,
                        <DropdownDivider key="divider" />,
                        <DropdownItem
                            key="delete"
                            icon="delete"
                            danger
                            onSelect={() => {
                                close();
                                void confirmDelete();
                            }}
                        >
                            Delete
                        </DropdownItem>,
                    ]}
                </Dropdown>
            )}
        </div>
    );
}

function WorkspaceGroup({
    app,
    state,
    workspace,
    sessions,
    filtering,
    actionFocus,
}: {
    readonly app: AppController;
    readonly state: AppState;
    readonly workspace: WorkspaceInfo;
    readonly sessions: SessionSummary[];
    readonly filtering: boolean;
    readonly actionFocus: RefObject<HTMLInputElement | null>;
}): React.ReactNode {
    const [open, setOpen] = useState(true);
    // Search reveals matches without changing the group's unfiltered disclosure state.
    const expanded = filtering || open;
    const needsTrust = !workspace.trusted;
    const trustTooltip =
        workspace.trustReasons.length > 0
            ? `This folder has ${workspace.trustReasons.join(' and ')}. None of it starts or applies until you trust the folder; trusting it lets tools in this workspace use its variables.`
            : 'Trust this workspace to allow its customizations to run and make it available for trusted-workspace features such as A2A publication.';

    return (
        <section className="htp-group htp-group--workspace" hidden={filtering && sessions.length === 0}>
            <div className="htp-group__header">
                <button
                    type="button"
                    className="htp-group__toggle"
                    aria-expanded={expanded}
                    disabled={filtering}
                    onClick={() => setOpen((current) => !current)}
                >
                    <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={13} />
                    <Icon name="folder" size={15} />
                    <span className="htp-truncate" title={workspace.path}>
                        {workspaceName(workspace.path)}
                    </span>
                    {workspace.branch && (
                        <span className="htp-group__branch" title={workspace.branch}>
                            {workspace.branch}
                        </span>
                    )}
                </button>
                <IconButton
                    icon="plus"
                    label="New session in this workspace"
                    onClick={() => {
                        void app.newSession({ workspacePath: workspace.path });
                    }}
                />
                <Dropdown
                    align="end"
                    className="htp-group__menu"
                    label={<Icon name="menu-dots" size={15} />}
                    triggerClass="htp-icon-button"
                    triggerTitle="Workspace actions"
                >
                    {(close) => [
                        <DropdownItem
                            key="new"
                            icon="plus"
                            onSelect={() => {
                                close();
                                void app.newSession({ workspacePath: workspace.path });
                            }}
                        >
                            New session
                        </DropdownItem>,
                        <DropdownItem
                            key="workflows"
                            icon="file-text"
                            onSelect={() => {
                                close();
                                app.openTab(
                                    {
                                        kind: 'workflows',
                                        title: `Workflows: ${workspaceName(workspace.path)}`,
                                        workspacePath: workspace.path,
                                    },
                                    { id: `workflows:${workspace.path}` },
                                );
                            }}
                        >
                            Workflows &amp; runs
                        </DropdownItem>,
                        <DropdownItem
                            key="reveal"
                            icon="external-link"
                            onSelect={() => {
                                close();
                                void window.htp?.showItemInFolder(workspace.path);
                            }}
                        >
                            Reveal in file manager
                        </DropdownItem>,
                        <DropdownItem
                            key="refresh"
                            icon="refresh"
                            onSelect={() => {
                                close();
                                void app.api
                                    .refreshWorkspace(workspace.path)
                                    .then(() => app.toast('success', 'Customizations reloaded'))
                                    .catch((error: unknown) => app.fail(error, 'Reloading'));
                            }}
                        >
                            Reload customizations
                        </DropdownItem>,
                        <DropdownDivider key="divider" />,
                        ...(workspace.trusted
                            ? [
                                  <DropdownItem
                                      key="untrust"
                                      icon="shield-x"
                                      onSelect={() => {
                                          close();
                                          void app.api
                                              .trustWorkspace(workspace.path, false)
                                              .then(() => app.refreshWorkspaces())
                                              .catch((error: unknown) => app.fail(error, 'Stopping trust'));
                                      }}
                                  >
                                      Stop trusting this workspace
                                  </DropdownItem>,
                              ]
                            : []),
                        <DropdownItem
                            key="close"
                            icon="x"
                            onSelect={() => {
                                close();
                                void app.closeWorkspace(workspace.path);
                            }}
                        >
                            Close workspace
                        </DropdownItem>,
                    ]}
                </Dropdown>
            </div>
            {expanded && (
                <div className="htp-group__items">
                    {sessions.map((session) => (
                        <SessionRow
                            key={session.id}
                            app={app}
                            session={session}
                            active={state.activeSessionId === session.id}
                            action={state.sessionActions.get(session.id)}
                            actionFocus={actionFocus}
                        />
                    ))}
                    {needsTrust && (
                        <button
                            type="button"
                            className="htp-trust"
                            title={trustTooltip}
                            onClick={() => {
                                app.api
                                    .trustWorkspace(workspace.path, true)
                                    .then(() => app.refreshWorkspaces())
                                    .catch((error: unknown) => app.fail(error, 'Trusting the workspace'));
                            }}
                        >
                            <Icon name="shield" size={14} /> Trust this workspace
                        </button>
                    )}
                </div>
            )}
        </section>
    );
}

/** Primary sidebar: session start, destinations, and the session list grouped by workspace. */
export function Sidebar({ app }: { readonly app: AppController }): React.ReactNode {
    const state = useStore(app.store);
    const [filter, setFilter] = useState('');
    const [doneOpen, setDoneOpen] = useState(false);
    const filtering = filter.trim().length > 0;
    const doneExpanded = filtering || doneOpen;
    const actionFocus = useRef<HTMLInputElement>(null);

    const groups = useMemo(
        () => sessionGroups(state.sessions, state.workspaces, filter),
        [state.sessions, state.workspaces, filter],
    );
    const noMatches =
        filtering &&
        groups.chats.length === 0 &&
        groups.done.length === 0 &&
        groups.workspaces.every(({ sessions }) => sessions.length === 0);
    const running = state.sessions.filter((session) => session.status === 'running').length;
    const attention = state.sessions.filter((session) => session.status === 'needs-input').length;

    return (
        <aside className="htp-sidebar" aria-label="Sessions">
            <div className="htp-sidebar__top">
                <button
                    type="button"
                    className="cyber-btn cyber-btn--sm cyber-btn--filled htp-new-session"
                    title="New session (Ctrl+N)"
                    onClick={() => app.selectSession()}
                >
                    <Icon name="plus" size={15} /> New session <kbd className="htp-kbd">Ctrl N</kbd>
                </button>
                <nav className="htp-destinations" aria-label="Destinations">
                    <button
                        type="button"
                        className="htp-destination"
                        onClick={() => {
                            void app.openTabKind('memories', 'Memories');
                        }}
                    >
                        <Icon name="file-text" size={16} /> Memories
                    </button>
                    <button
                        type="button"
                        className="htp-destination"
                        onClick={() => {
                            void app.openTabKind('automations', 'Automations');
                        }}
                    >
                        <Icon name="calendar" size={16} /> Automations
                    </button>
                    <button
                        type="button"
                        className="htp-destination"
                        onClick={() => {
                            void app.openTabKind('customizations', 'Customizations');
                        }}
                    >
                        <Icon name="sliders" size={16} /> Customizations
                        {(state.customizations?.agents.length ?? 0) + (state.customizations?.skills.length ?? 0) >
                            0 && (
                            <span className="htp-destination__count">
                                {(state.customizations?.agents.length ?? 0) +
                                    (state.customizations?.skills.length ?? 0)}
                            </span>
                        )}
                    </button>
                </nav>
                <div className="htp-sidebar__section">
                    <span className="htp-sidebar__heading">Sessions</span>
                    {attention > 0 && (
                        <span
                            className="cyber-badge cyber-badge--sm cyber-badge--yellow"
                            title="Sessions waiting for your input"
                        >
                            {attention} needs you
                        </span>
                    )}
                    {running > 0 && (
                        <span className="htp-sidebar__running" title={`${running} running`}>
                            <Spinner size={12} /> {running}
                        </span>
                    )}
                </div>
                <label className="htp-search">
                    <Icon name="search" size={14} />
                    <input
                        ref={actionFocus}
                        className="cyber-input cyber-input--sm"
                        type="search"
                        placeholder="Filter sessions"
                        value={filter}
                        onChange={(event) => setFilter(event.target.value)}
                        aria-label="Filter sessions"
                    />
                </label>
            </div>
            <div className="htp-sidebar__tree" role="tree" aria-label="Session list">
                <section className="htp-group" hidden={filtering && groups.chats.length === 0}>
                    <div className="htp-group__header htp-group__header--plain">
                        <span className="htp-group__name htp-grow">Chats</span>
                        <IconButton
                            icon="plus"
                            label="New session without a workspace"
                            onClick={() => {
                                void app.newSession({ workspacePath: undefined });
                            }}
                        />
                    </div>
                    {groups.chats.length > 0 && (
                        <div className="htp-group__items">
                            {groups.chats.map((session) => (
                                <SessionRow
                                    key={session.id}
                                    app={app}
                                    session={session}
                                    active={state.activeSessionId === session.id}
                                    action={state.sessionActions.get(session.id)}
                                    actionFocus={actionFocus}
                                />
                            ))}
                        </div>
                    )}
                </section>
                {groups.workspaces.map(({ path, workspace, sessions }) =>
                    workspace ? (
                        <WorkspaceGroup
                            key={path}
                            app={app}
                            state={state}
                            workspace={workspace}
                            sessions={sessions}
                            filtering={filtering}
                            actionFocus={actionFocus}
                        />
                    ) : (
                        <section key={path} className="htp-group htp-group--workspace">
                            <button
                                type="button"
                                className="htp-group__header htp-group__header--button"
                                title={`${path} — open this folder to resume its sessions`}
                                onClick={() => {
                                    void app.openWorkspace(path);
                                }}
                            >
                                <Icon name="folder" size={15} />
                                <span className="htp-truncate">{workspaceName(path)}</span>
                                <span className="htp-text-muted">Closed</span>
                            </button>
                            <div className="htp-group__items">
                                {sessions.map((session) => (
                                    <SessionRow
                                        key={session.id}
                                        app={app}
                                        session={session}
                                        active={state.activeSessionId === session.id}
                                        action={state.sessionActions.get(session.id)}
                                        actionFocus={actionFocus}
                                    />
                                ))}
                            </div>
                        </section>
                    ),
                )}
                {groups.done.length > 0 && (
                    <section className="htp-group">
                        <button
                            type="button"
                            className="htp-group__header htp-group__header--button"
                            aria-expanded={doneExpanded}
                            disabled={filtering}
                            onClick={() => setDoneOpen((current) => !current)}
                        >
                            <Icon name={doneExpanded ? 'chevron-down' : 'chevron-right'} size={13} />
                            <Icon name="check" size={15} />
                            <span className="htp-group__name">Done</span>
                            <span className="htp-text-muted">{groups.done.length}</span>
                        </button>
                        {doneExpanded && (
                            <div className="htp-group__items">
                                {groups.done.map((session) => (
                                    <SessionRow
                                        key={session.id}
                                        app={app}
                                        session={session}
                                        active={state.activeSessionId === session.id}
                                        action={state.sessionActions.get(session.id)}
                                        actionFocus={actionFocus}
                                    />
                                ))}
                            </div>
                        )}
                    </section>
                )}
                {noMatches ? (
                    <div className="htp-sidebar__empty" role="status">
                        No matching sessions.
                    </div>
                ) : (
                    state.sessions.length === 0 &&
                    state.phase === 'ready' && <div className="htp-sidebar__empty">No sessions yet.</div>
                )}
            </div>
            <div className="htp-sidebar__footer">
                <button
                    type="button"
                    className="htp-destination"
                    onClick={() => {
                        void app.pickWorkspace();
                    }}
                >
                    <Icon name="folder-open" size={16} /> Open folder
                </button>
                <button
                    type="button"
                    className="htp-destination"
                    onClick={() => app.openTab({ kind: 'settings', title: 'Settings' }, { id: 'settings' })}
                >
                    <Icon name="settings" size={16} /> Settings
                </button>
                <span className="htp-grow" />
                <IconButton
                    icon="menu"
                    label="Toggle sidebar (Ctrl+B)"
                    onClick={() => {
                        void app.menuAction('toggle-sidebar');
                    }}
                />
            </div>
        </aside>
    );
}
