import { useEffect, useMemo, useRef, useState } from 'react';
import { useSession, type SessionHost } from '../hooks/useSession';
import { workspaceName, type AppState } from '../state/app';
import type { AppController } from '../state/controller';
import { useStore } from '../state/store';
import { Composer } from './Composer';
import { Transcript } from './Transcript';
import { Icon, Spinner } from './ui';

/** Session title that renames in place on double click. */
function SessionTitle({ app, id, title }: { app: AppController; id: string; title: string }): React.ReactNode {
    const [editing, setEditing] = useState(false);
    const [value, setValue] = useState(title);
    const input = useRef<HTMLInputElement>(null);
    useEffect(() => {
        setValue(title);
    }, [title]);
    useEffect(() => {
        if (editing) {
            input.current?.select();
        }
    }, [editing]);
    if (editing) {
        return (
            <form
                className="htp-grow"
                onSubmit={(event) => {
                    event.preventDefault();
                    setEditing(false);
                    if (value.trim() && value.trim() !== title) {
                        void app.renameSession(id, value.trim());
                    }
                }}
            >
                <input
                    ref={input}
                    className="cyber-input cyber-input--sm"
                    value={value}
                    aria-label="Session title"
                    onChange={(event) => setValue(event.target.value)}
                    onBlur={() => setEditing(false)}
                    onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                            setValue(title);
                            setEditing(false);
                        }
                    }}
                />
            </form>
        );
    }
    return (
        <button type="button" className="htp-title" title={`${title} · double-click to rename`} onDoubleClick={() => setEditing(true)}>
            {title}
        </button>
    );
}

function Welcome({ app, state }: { app: AppController; state: AppState }): React.ReactNode {
    const recent = state.sessions.filter((session) => !session.done).slice(0, 4);
    return (
        <div className="htp-welcome">
            <div className="htp-welcome__inner">
                <div className="htp-welcome__mark" aria-hidden="true">
                    <Icon name="circuit" size={44} />
                </div>
                <h1 className="htp-welcome__title">What&apos;s the move, {state.runtime?.userName ?? 'there'}?</h1>
                <Composer app={app} placeholder="Pitch your idea" autoFocus />
                {recent.length > 0 && (
                    <div className="htp-welcome__recent">
                        <div className="htp-welcome__label">Recent sessions</div>
                        {recent.map((session) => (
                            <button key={session.id} type="button" className="htp-recent" onClick={() => app.selectSession(session.id)}>
                                <Icon name="message" size={15} />
                                <span className="htp-truncate">{session.title}</span>
                                {session.workspacePath && <span className="htp-text-muted">{workspaceName(session.workspacePath)}</span>}
                            </button>
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}

/** The main area: the welcome screen for a new session, or the open session's conversation. */
export function ChatView({ app }: { app: AppController }): React.ReactNode {
    const state = useStore(app.store);
    const session = state.sessions.find((candidate) => candidate.id === state.activeSessionId);
    const [queued, setQueued] = useState<string[]>([]);
    const callbacks = useMemo(
        () => ({
            onChanged: () => {
                clearTimeout(callbacks.timer);
                callbacks.timer = setTimeout(() => void app.refreshSessions(), 150);
            },
            onError: (message: string) => app.toast('error', 'Agent error', message),
            onQueued: (content: string) => setQueued((current) => [...current, content]),
            timer: undefined as ReturnType<typeof setTimeout> | undefined,
        }),
        [app],
    );
    const host = useMemo<SessionHost>(
        () => ({ api: app.api, sessions: state.sessions, controllerFor: (path) => app.controllerFor(path), ...callbacks }),
        [app, state.sessions, callbacks],
    );
    const connected = useSession(host, session?.id);
    const running = connected.view.running;

    useEffect(() => {
        if (!running) {
            setQueued([]);
        }
    }, [running]);

    // Escape stops a running agent, as in the VS Code Agents window.
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === 'Escape' && connected.connection?.view.state.running && !(document.activeElement instanceof HTMLInputElement)) {
                connected.connection.abort().catch((error: unknown) => app.fail(error, 'Stopping the agent'));
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return (): void => window.removeEventListener('keydown', onKeyDown);
    }, [connected.connection, app]);

    if (!session || !connected.connection) {
        return <Welcome app={app} state={state} />;
    }
    const workspace = state.workspaces.find((candidate) => candidate.path === session.workspacePath);
    return (
        <div className="htp-chat">
            <header className="htp-chat__header">
                {session.status === 'running' ? <Spinner /> : <Icon name={session.status === 'needs-input' ? 'help' : 'message'} size={16} className={session.status === 'needs-input' ? 'cyber-text-yellow' : 'htp-text-muted'} />}
                <SessionTitle app={app} id={session.id} title={session.title} />
                <span className="htp-grow" />
                {workspace && (
                    <span className="htp-chat__workspace" title={workspace.path}>
                        <Icon name="folder" size={14} />
                        {workspaceName(workspace.path)}
                        {workspace.branch && <span className="htp-text-muted">{workspace.branch}</span>}
                    </span>
                )}
            </header>
            <Transcript app={app} connection={connected.connection} view={connected.view} queued={queued} />
            <Composer app={app} session={{ connection: connected.connection, view: connected.view }} placeholder="Ask anything, or describe a task" />
        </div>
    );
}
