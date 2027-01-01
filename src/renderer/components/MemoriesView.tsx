import { useEffect, useState } from 'react';
import { MEMORY_KEY_PATTERN, MEMORY_NOTE_LIMIT, MEMORY_VALUE_LIMIT, type MemoryOwner } from '../../shared/agent-memory';
import { errorMessage } from '../lib/format';
import { workspaceName } from '../state/app';
import type { AppController } from '../state/controller';
import { useStore } from '../state/store';
import { Alert, Icon, Spinner } from './ui';

const DESKTOP_OWNER = '["local"]';

function MemoryNotes({
    app,
    workspacePath,
    owner,
}: {
    readonly app: AppController;
    readonly workspacePath?: string;
    readonly owner: MemoryOwner;
}): React.ReactNode {
    const [notes, setNotes] = useState<Record<string, string>>();
    const [error, setError] = useState<string>();
    const [revision, setRevision] = useState(0);
    const [busy, setBusy] = useState(false);
    const [editing, setEditing] = useState<string | null>();
    const [key, setKey] = useState('');
    const [value, setValue] = useState('');

    useEffect(() => {
        let current = true;
        void app.api
            .memories(owner.id, workspacePath)
            .then((result) => {
                if (current) {
                    setNotes(result.notes);
                    setError(undefined);
                }
            })
            .catch((reason: unknown) => {
                if (current) {
                    setError(errorMessage(reason));
                }
            });

        return () => {
            current = false;
        };
    }, [app, owner.id, workspacePath, revision]);

    const change = async (action: () => Promise<{ notes: Record<string, string> }>): Promise<void> => {
        setBusy(true);
        setError(undefined);

        try {
            setNotes((await action()).notes);
            setEditing(undefined);
        } catch (reason) {
            setError(errorMessage(reason));
        } finally {
            setBusy(false);
        }
    };
    const remove = async (noteKey?: string): Promise<void> => {
        setBusy(true);

        try {
            const subject = noteKey ? `Delete “${noteKey}”` : 'Delete every note';
            const confirmed = await app.confirm({
                title: noteKey ? 'Delete memory' : 'Clear all memories',
                message: `${subject} for ${owner.label} in ${workspacePath ?? 'chats without a workspace'}? This cannot be undone.`,
                confirmLabel: noteKey ? 'Delete' : 'Clear all',
                danger: true,
            });

            if (confirmed) {
                await change(() =>
                    noteKey
                        ? app.api.updateMemory(owner.id, noteKey, null, workspacePath)
                        : app.api.clearMemories(owner.id, workspacePath),
                );
            }
        } finally {
            setBusy(false);
        }
    };
    const count = Object.keys(notes ?? {}).length;

    return (
        <section aria-label={`Notes for ${owner.label}`}>
            <div className="htp-memories__actions">
                <span className="htp-text-muted">
                    {count} / {MEMORY_NOTE_LIMIT} notes
                </span>
                <button
                    type="button"
                    className="cyber-btn cyber-btn--sm"
                    disabled={busy || editing !== undefined || (notes === undefined && !error)}
                    onClick={() => {
                        setNotes(undefined);
                        setError(undefined);
                        setRevision((number) => number + 1);
                    }}
                >
                    <Icon name="refresh" size={14} /> Refresh notes
                </button>
                <button
                    type="button"
                    className="cyber-btn cyber-btn--sm"
                    disabled={busy || notes === undefined || count >= MEMORY_NOTE_LIMIT}
                    onClick={() => {
                        setEditing(null);
                        setKey('');
                        setValue('');
                    }}
                >
                    <Icon name="plus" size={14} /> Add note
                </button>
                <button
                    type="button"
                    className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                    disabled={busy || count === 0}
                    onClick={() => {
                        void remove();
                    }}
                >
                    Clear all
                </button>
            </div>
            {error && (
                <Alert tone="error" title="Could not manage memories">
                    {error}
                </Alert>
            )}
            {notes === undefined && !error && <Spinner />}
            {notes !== undefined && count === 0 && (
                <p className="htp-text-muted">No memories for this workspace and owner yet.</p>
            )}
            <ul className="htp-memories__list">
                {Object.entries(notes ?? {}).map(([noteKey, noteValue]) => (
                    <li className="cyber-card htp-memories__note" key={noteKey}>
                        <strong>{noteKey}</strong>
                        <p>{noteValue}</p>
                        <div className="htp-memories__actions">
                            <button
                                type="button"
                                className="cyber-btn cyber-btn--sm"
                                disabled={busy}
                                onClick={() => {
                                    setEditing(noteKey);
                                    setKey(noteKey);
                                    setValue(noteValue);
                                }}
                            >
                                Edit
                            </button>
                            <button
                                type="button"
                                className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                                disabled={busy}
                                onClick={() => {
                                    void remove(noteKey);
                                }}
                            >
                                Delete
                            </button>
                        </div>
                    </li>
                ))}
            </ul>
            {editing !== undefined && (
                <form
                    className="cyber-card htp-memories__form"
                    onSubmit={(event) => {
                        event.preventDefault();

                        if (editing === null && Object.hasOwn(notes ?? {}, key)) {
                            setError('That key already exists. Edit its note instead.');

                            return;
                        }

                        void change(() => app.api.updateMemory(owner.id, key, value, workspacePath));
                    }}
                >
                    <h3>{editing === null ? 'Add memory' : 'Edit memory'}</h3>
                    <label>
                        Key
                        <input
                            className="cyber-input"
                            required
                            pattern={MEMORY_KEY_PATTERN}
                            maxLength={48}
                            disabled={busy || editing !== null}
                            value={key}
                            onChange={(event) => setKey(event.target.value)}
                            placeholder="review-style"
                        />
                    </label>
                    <p className="htp-text-muted">
                        Start with a lowercase letter; use lowercase letters, digits and hyphens.
                    </p>
                    <label>
                        Note
                        <textarea
                            className="cyber-input"
                            required
                            maxLength={MEMORY_VALUE_LIMIT}
                            rows={4}
                            disabled={busy}
                            value={value}
                            onChange={(event) => setValue(event.target.value)}
                        />
                    </label>
                    <span className="htp-text-muted">
                        {value.length} / {MEMORY_VALUE_LIMIT} characters
                    </span>
                    <div className="htp-memories__actions">
                        <button
                            type="submit"
                            className="cyber-btn cyber-btn--sm cyber-btn--filled"
                            disabled={busy || !value.trim()}
                        >
                            Save note
                        </button>
                        <button
                            type="button"
                            className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                            disabled={busy}
                            onClick={() => setEditing(undefined)}
                        >
                            Cancel
                        </button>
                    </div>
                </form>
            )}
        </section>
    );
}

function WorkspaceMemories({
    app,
    workspacePath,
}: {
    readonly app: AppController;
    readonly workspacePath?: string;
}): React.ReactNode {
    const [owners, setOwners] = useState<MemoryOwner[]>();
    const [ownerId, setOwnerId] = useState(DESKTOP_OWNER);
    const [error, setError] = useState<string>();
    const [revision, setRevision] = useState(0);
    useEffect(() => {
        let current = true;
        void app.api
            .memoryOwners(workspacePath)
            .then((result) => {
                if (current) {
                    setOwners(result);
                    setError(undefined);
                }
            })
            .catch((reason: unknown) => {
                if (current) {
                    setError(errorMessage(reason));
                }
            });

        return () => {
            current = false;
        };
    }, [app, workspacePath, revision]);
    const owner = owners?.find((candidate) => candidate.id === ownerId);

    return (
        <>
            <div className="htp-memories__actions">
                <label>
                    Owner
                    <select
                        className="cyber-select"
                        aria-label="Memory owner"
                        value={ownerId}
                        onChange={(event) => setOwnerId(event.target.value)}
                        disabled={!owners}
                    >
                        {(owners ?? [{ id: DESKTOP_OWNER, label: 'Desktop' }]).map((item) => (
                            <option key={item.id} value={item.id}>
                                {item.label}
                            </option>
                        ))}
                    </select>
                </label>
                <button
                    type="button"
                    className="cyber-btn cyber-btn--sm"
                    onClick={() => setRevision((number) => number + 1)}
                >
                    Refresh owners
                </button>
            </div>
            {error && (
                <Alert tone="error" title="Could not load memory owners">
                    {error}
                </Alert>
            )}
            {!owners && !error && <Spinner />}
            {owner && <MemoryNotes key={owner.id} app={app} workspacePath={workspacePath} owner={owner} />}
        </>
    );
}

export function MemoriesView({ app }: { readonly app: AppController }): React.ReactNode {
    const state = useStore(app.store);
    const [workspacePath, setWorkspacePath] = useState(() => {
        const session = state.sessions.find((candidate) => candidate.id === state.activeSessionId);

        return (session ? session.workspacePath : state.draft.workspacePath) ?? '';
    });
    const selectedPath = state.workspaces.some((workspace) => workspace.path === workspacePath) ? workspacePath : '';

    return (
        <div className="htp-memories">
            <h2>Memories</h2>
            <p className="htp-text-muted">
                Agents can save durable preferences and project decisions here and consult them when useful in future
                conversations. Never store credentials or secrets.
            </p>
            <label>
                Workspace
                <select
                    className="cyber-select"
                    aria-label="Memory workspace"
                    value={selectedPath}
                    onChange={(event) => setWorkspacePath(event.target.value)}
                >
                    <option value="">Chats without a workspace</option>
                    {state.workspaces
                        .filter((workspace) => workspace.path)
                        .map((workspace) => (
                            <option key={workspace.path} value={workspace.path}>
                                {workspaceName(workspace.path)}
                            </option>
                        ))}
                </select>
            </label>
            <WorkspaceMemories key={selectedPath} app={app} workspacePath={selectedPath || undefined} />
        </div>
    );
}
