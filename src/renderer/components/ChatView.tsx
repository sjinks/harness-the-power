import { useEffect, useMemo, useRef, useState } from 'react';
import type { AppState } from '../state/app';
import { workspaceName } from '../state/app';
import { currentRunStop } from '../../shared/run-status';
import type { SessionSummary } from '../../shared/protocol';
import { pendingUserMessage } from '../lib/messages';
import {
    beginComposerSubmission,
    contextScope,
    finishComposerSubmission,
    setContextDraft,
    setPromptDraft,
    setToolDraft,
} from '../lib/file-context';
import { SessionConnection } from '../hooks/useSession';
import type { AppController } from '../state/controller';
import { useStore } from '../state/store';
import { Composer } from './Composer';
import { ContextStatus } from './ContextStatus';
import { Transcript } from './Transcript';
import { sessionActionLabel } from './session-action-label';
import { Icon, Spinner } from './ui';

/** Session title with native button activation for in-place rename. */
function SessionTitle({
    app,
    id,
    title,
    disabled,
}: {
    readonly app: AppController;
    readonly id: string;
    readonly title: string;
    readonly disabled: boolean;
}): React.ReactNode {
    const [editing, setEditing] = useState(false);
    const [value, setValue] = useState(title);
    // Follows a title renamed elsewhere. Adjusting state while rendering rerenders at once, before anything is shown.
    const [shownTitle, setShownTitle] = useState(title);

    if (shownTitle !== title) {
        setShownTitle(title);
        setValue(title);
    }

    const input = useRef<HTMLInputElement>(null);
    const titleButton = useRef<HTMLButtonElement>(null);
    const restoreFocus = useRef(false);
    useEffect(() => {
        if (editing) {
            input.current?.focus();
            input.current?.select();
        } else if (restoreFocus.current) {
            restoreFocus.current = false;

            // A click elsewhere while leaving the editor must keep its own focus.
            if (document.activeElement === document.body) {
                titleButton.current?.focus();
            }
        }
    }, [editing]);

    if (editing) {
        return (
            <form
                className="htp-chat__rename"
                onSubmit={(event) => {
                    event.preventDefault();
                    restoreFocus.current = true;
                    setEditing(false);

                    if (!app.state.sessionActions.has(id) && value.trim() && value.trim() !== title) {
                        void app.renameSession(id, value.trim());
                    }
                }}
            >
                <input
                    ref={input}
                    className="cyber-input cyber-input--sm"
                    value={value}
                    aria-label="Session title"
                    disabled={disabled}
                    onChange={(event) => setValue(event.target.value)}
                    onBlur={() => {
                        setValue(title);
                        setEditing(false);
                    }}
                    onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                            event.preventDefault();
                            event.stopPropagation();
                            restoreFocus.current = true;
                            setValue(title);
                            setEditing(false);
                        }
                    }}
                />
            </form>
        );
    }

    return (
        <button
            ref={titleButton}
            type="button"
            className="htp-title"
            aria-label={disabled ? title : `${title}, rename session`}
            title={disabled ? title : `${title} · Click to rename`}
            disabled={disabled}
            onClick={() => {
                if (!app.state.sessionActions.has(id)) {
                    setValue(title);
                    setEditing(true);
                }
            }}
        >
            {title}
        </button>
    );
}

function Welcome({ app, state }: { readonly app: AppController; readonly state: AppState }): React.ReactNode {
    const recent = state.sessions.filter((session) => !session.done).slice(0, 4);

    return (
        <div className="htp-welcome">
            <div className="htp-welcome__inner">
                <h1 className="htp-welcome__title">What&apos;s the move, {state.runtime?.userName ?? 'there'}?</h1>
                <Composer app={app} placeholder="Pitch your idea" autoFocus={state.focusWelcomeComposer !== false} />
                {recent.length > 0 && (
                    <div className="htp-welcome__recent">
                        <div className="htp-welcome__label">Recent sessions</div>
                        {recent.map((session) => (
                            <button
                                key={session.id}
                                type="button"
                                className="htp-recent"
                                onClick={() => app.selectSession(session.id)}
                            >
                                <Icon name="message" size={15} />
                                <span className="htp-truncate">{session.title}</span>
                                {session.workspacePath && (
                                    <span className="htp-text-muted">{workspaceName(session.workspacePath)}</span>
                                )}
                            </button>
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}

/** The conversation of one session. Its parent keys it by session, so switching sessions makes a new connection. */
function SessionPane({
    app,
    state,
    session,
}: {
    readonly app: AppController;
    readonly state: AppState;
    readonly session: SessionSummary;
}): React.ReactNode {
    const callbacks = useMemo(
        () => ({
            onChanged: () => {
                clearTimeout(callbacks.timer);
                callbacks.timer = setTimeout(() => {
                    void app.refreshSessions();
                }, 150);
            },
            onError: (message: string) => app.toast('error', 'Agent error', message),
            // What the agent edited belongs in open editors, the file tree and the Changes panel without a manual refresh.
            onFilesChanged: () => {
                clearTimeout(callbacks.filesTimer);
                callbacks.filesTimer = setTimeout(() => {
                    app.filesChanged();
                    app.scheduleGitRefresh();
                }, 400);
            },
            timer: undefined as ReturnType<typeof setTimeout> | undefined,
            filesTimer: undefined as ReturnType<typeof setTimeout> | undefined,
        }),
        [app],
    );
    // Made once per session. Nothing is sent to the runtime until the effect below opens it.
    const [connection] = useState(
        () =>
            new SessionConnection(app.api, {
                controllerId: app.controllerFor(session.workspacePath),
                threadId: session.id,
                workspacePath: session.workspacePath,
                ...callbacks,
            }),
    );
    const view = useStore(connection.view);
    const action = state.sessionActions.get(session.id);
    const [openingMessage] = useState(() => {
        const content = app.openingPrompt(session.id);

        return content ? pendingUserMessage('pending-opening', content) : undefined;
    });
    const transcriptView =
        openingMessage && app.openingPrompt(session.id)
            ? { ...view, liveMessages: [openingMessage, ...view.liveMessages] }
            : view;
    const pane = useRef<HTMLDivElement>(null);

    useEffect(() => {
        void connection.open();

        return (): void => connection.close();
    }, [connection]);

    useEffect(() => {
        const scope = contextScope(session.workspacePath, session.id);

        if (
            view.status === 'live' &&
            !action &&
            !app.state.sessionActions.has(session.id) &&
            !app.state.composerSubmissions.has(scope)
        ) {
            const opening = app.takeOpeningPrompt(session.id);

            if (opening) {
                const request = beginComposerSubmission(app, scope);

                if (!request) {
                    return;
                }

                const { content, draft } = opening;
                const prompt = draft?.text;
                const context = draft?.context;
                const disabledTools = draft?.disabledTools;
                connection
                    .send(content, openingMessage, undefined, undefined, disabledTools, context?.images)
                    .then(() => {
                        setPromptDraft(app, scope, (current) => (current === prompt ? '' : current));

                        if (app.state.contextDrafts.get(scope) === context) {
                            setContextDraft(app, scope);
                        }

                        if (disabledTools && app.state.toolDrafts.get(scope) === disabledTools) {
                            setToolDraft(app, scope);
                        }
                    })
                    .catch((error: unknown) => app.fail(error, 'Sending the message'))
                    .finally(() => finishComposerSubmission(app, scope, request));
            }
        }
    }, [action, app, connection, openingMessage, session.id, session.workspacePath, view.status]);

    // Escape stops a running agent, as in the VS Code Agents window. The conversation has to be the one on screen,
    // and nothing nearer may have taken the key: a menu or the `/` commands that closed on it closed on that key.
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent): void => {
            if (
                event.key !== 'Escape' ||
                event.defaultPrevented ||
                app.state.sessionActions.has(session.id) ||
                !(connection.view.state.running || connection.view.state.submitting) ||
                !pane.current?.checkVisibility() ||
                document.activeElement instanceof HTMLInputElement
            ) {
                return;
            }

            connection.abort().catch((error: unknown) => app.fail(error, 'Stopping the agent'));
        };

        window.addEventListener('keydown', onKeyDown);

        return (): void => window.removeEventListener('keydown', onKeyDown);
    }, [connection, app, session.id]);

    const workspace = state.workspaces.find((candidate) => candidate.path === session.workspacePath);
    const stop = currentRunStop(view.runStatus);
    const running =
        view.running || view.submitting || view.continuing === true || (session.status === 'running' && !stop);

    async function copySessionId(): Promise<void> {
        try {
            await (window.htp ? window.htp.copyText(session.id) : navigator.clipboard.writeText(session.id));
            app.toast('success', 'Session ID copied', session.id);
        } catch (error) {
            app.fail(error, 'Copying the session ID');
        }
    }

    return (
        <div className="htp-chat" ref={pane}>
            <header className="htp-chat__header">
                {running || action ? (
                    <Spinner />
                ) : (
                    <Icon
                        name={session.status === 'needs-input' ? 'help' : 'message'}
                        size={16}
                        className={session.status === 'needs-input' ? 'cyber-text-yellow' : 'htp-text-muted'}
                    />
                )}
                <div className="htp-chat__identity">
                    <SessionTitle app={app} id={session.id} title={session.title} disabled={action !== undefined} />
                    {workspace && (
                        <span className="htp-chat__workspace" title={workspace.path}>
                            <Icon name="folder" size={13} />
                            <span className="htp-truncate">{workspaceName(workspace.path)}</span>
                            {workspace.branch && (
                                <span className="htp-chat__branch htp-truncate" title={workspace.branch}>
                                    {workspace.branch}
                                </span>
                            )}
                        </span>
                    )}
                </div>
                <span role="status" className="htp-text-muted">
                    {action && sessionActionLabel[action]}
                </span>
                {!action && !running && stop && (
                    <span className="cyber-badge cyber-badge--sm" role="status" title={stop.reason}>
                        {stop.kind}
                    </span>
                )}
                <button
                    type="button"
                    className="htp-session-id"
                    aria-label="Copy session ID"
                    title={`Session ID (Mastra thread ID): ${session.id} · click to copy`}
                    onClick={() => {
                        void copySessionId();
                    }}
                >
                    <Icon name="clipboard" size={13} />
                    <span className="htp-session-id__text">ID: {session.id.slice(0, 8)}</span>
                </button>
            </header>
            <Transcript app={app} connection={connection} view={transcriptView} />
            <ContextStatus app={app} connection={connection} view={view} settings={state.settings} />
            <Composer app={app} session={{ connection, view }} placeholder="Ask anything, or describe a task" />
        </div>
    );
}

/** The main area: the welcome screen for a new session, or the open session's conversation. */
export function ChatView({ app }: { readonly app: AppController }): React.ReactNode {
    const state = useStore(app.store);
    const session = state.sessions.find((candidate) => candidate.id === state.activeSessionId);

    if (session?.workspacePath && !state.workspaces.some((workspace) => workspace.path === session.workspacePath)) {
        return (
            <div className="htp-welcome">
                <div className="htp-workspace-recovery">
                    <h2>{session.title}</h2>
                    <p>This session belongs to {session.workspacePath}. Its workspace is not open.</p>
                    <p>
                        If the folder is unavailable, restore it at this path and retry. The saved conversation is
                        retained.
                    </p>
                    <button type="button" className="cyber-btn" onClick={() => app.selectSession(session.id)}>
                        Open workspace / retry
                    </button>
                </div>
            </div>
        );
    }

    return session ? (
        <SessionPane key={session.id} app={app} state={state} session={session} />
    ) : (
        <Welcome app={app} state={state} />
    );
}
