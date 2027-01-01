import { type SubmitEvent, useEffect, useState } from 'react';
import {
    MERGERY_INSTRUCTIONS_LIMIT,
    MERGERY_MODES,
    MERGERY_ORIGIN,
    MERGERY_REPLY_LIMIT,
    MERGERY_SCRATCH_WORKSPACE,
    type MergeryAction,
    type MergeryJob,
    type MergeryPreferences,
    type MergerySettingsView,
    type MergeryStatus,
} from '../../shared/mergery';
import type { ModelRouterDefinition } from '../../shared/model-router';
import { ModelPicker } from './pickers';
import type { ModelInfo, WorkspaceInfo } from '../../shared/protocol';
import type { AppController } from '../state/controller';

const STATUS = {
    paused: { label: 'Paused', tone: 'chrome' },
    listening: { label: 'Listening for requests', tone: 'green' },
    working: { label: 'Writing a reply', tone: 'green' },
    saving: { label: 'Saving completed request', tone: 'magenta' },
    error: { label: 'Needs attention', tone: 'magenta' },
} satisfies Record<MergeryStatus['state'], { label: string; tone: string }>;

const PENDING = {
    'configure-global': 'Saving global instructions…',
    'review-audiences': 'Checking readers…',
    'confirm-audiences': 'Saving reviewed readers…',
    'reset-storage': 'Resetting stored pairings…',
    'retry-storage': 'Retrying secure storage…',
    status: 'Checking connection…',
    connect: 'Verifying pairing…',
    enable: 'Enabling replies…',
    pause: 'Pausing replies…',
    disconnect: 'Disconnecting…',
    configure: 'Saving agent settings…',
    run: 'Starting session…',
    publish: 'Publishing reply…',
    'prepare-reply': 'Preparing draft…',
    skip: 'Skipping request…',
} satisfies Record<MergeryAction['type'], string>;

function ReplyRecovery({
    app,
    job,
    workspaces,
    disabled,
    onPrepare,
}: {
    readonly app: AppController;
    readonly job: MergeryJob;
    readonly workspaces: WorkspaceInfo[];
    readonly disabled: boolean;
    readonly onPrepare: (text: string) => void;
}) {
    const [text, setText] = useState('');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');

    async function loadReply(sessionId: string) {
        setLoading(true);
        setError('');

        try {
            const session = app.state.sessions.find(({ id }) => id === sessionId);
            const controllerId = session?.workspacePath
                ? workspaces.find(({ path }) => path === session.workspacePath)?.controllerId
                : session && 'quick';

            if (!controllerId) {
                throw new Error('Open the Harness session first, or paste its reply below.');
            }

            const { messages } = await app.api.mastra
                .getAgentController(controllerId)
                .session(sessionId)
                .listMessages(sessionId, {
                    perPage: false,
                    orderBy: { field: 'createdAt', direction: 'DESC' },
                });
            const reply = messages
                .filter(({ role }) => role === 'assistant')
                .map((message) =>
                    message.content.parts
                        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
                        .join('\n\n')
                        .trim(),
                )
                .find(Boolean);

            if (!reply) {
                throw new Error('The session has no saved assistant reply yet.');
            }

            setText(reply);
        } catch (failure) {
            setError(failure instanceof Error ? failure.message : 'Could not load the session reply.');
        } finally {
            setLoading(false);
        }
    }

    return (
        <details className="htp-mergery-vip">
            <summary>Prepare a reply without rerunning</summary>
            <form
                className="htp-mergery-form"
                onSubmit={(event) => {
                    event.preventDefault();
                    onPrepare(text);
                }}
            >
                {job.sessionId && (
                    <div>
                        <button
                            type="button"
                            className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                            disabled={disabled || loading}
                            onClick={() => {
                                if (job.sessionId) {
                                    void loadReply(job.sessionId);
                                }
                            }}
                        >
                            {loading ? 'Loading reply…' : 'Load latest session reply'}
                        </button>
                    </div>
                )}
                <label className="htp-mergery-instructions">
                    Reply text
                    <textarea
                        className="cyber-input cyber-input--sm"
                        value={text}
                        rows={5}
                        disabled={disabled || loading}
                        onChange={(event) => setText(event.currentTarget.value)}
                    />
                </label>
                {text.length > MERGERY_REPLY_LIMIT && (
                    <p role="status">Shorten the draft to {MERGERY_REPLY_LIMIT} characters.</p>
                )}
                {error && (
                    <p className="cyber-alert cyber-alert--warning" role="alert">
                        {error}
                    </p>
                )}
                <div>
                    <button
                        type="submit"
                        className="cyber-btn cyber-btn--sm"
                        disabled={disabled || loading || !text.trim() || text.length > MERGERY_REPLY_LIMIT}
                    >
                        Review draft
                    </button>
                </div>
            </form>
        </details>
    );
}

export function MergerySettings({
    app,
    workspaces,
    models,
    routers,
}: {
    readonly app: AppController;
    readonly workspaces: WorkspaceInfo[];
    readonly models: ModelInfo[];
    readonly routers: ModelRouterDefinition[];
}) {
    const bridge = window.htp;
    const [view, setView] = useState<MergerySettingsView>();
    const [audienceReview, setAudienceReview] = useState<MergerySettingsView['audienceReview']>();
    const [selectedAudiences, setSelectedAudiences] = useState<string[]>([]);
    const [selected, setSelected] = useState<string>();
    const [editor, setEditor] = useState<'add' | 'change'>();
    const [modelDraft, setModelDraft] = useState<{ pairingId: string; modelId: string; routerId?: string }>();
    const [pending, setPending] = useState<MergeryAction['type']>();
    const [loadError, setLoadError] = useState(false);
    const [resetConfirmation, setResetConfirmation] = useState('');
    const [error, setError] = useState('');
    useEffect(() => {
        if (!bridge || (pending && pending !== 'review-audiences')) {
            return undefined;
        }

        let current = true;
        const refresh = () => {
            void bridge.mergery({ type: 'status' }).then(
                (next) => {
                    if (current) {
                        setView(next);
                        setLoadError(false);
                    }
                },
                () => {
                    if (current) {
                        setLoadError(true);
                    }
                },
            );
        };

        refresh();
        const timer = setInterval(refresh, 2000);

        return () => {
            current = false;
            clearInterval(timer);
        };
    }, [bridge, pending]);

    useEffect(() => {
        void app.loadModels();
        void app.loadModelRouters();
    }, [app]);

    async function send(action: MergeryAction) {
        setPending(action.type);
        setError('');
        setAudienceReview(undefined);

        try {
            if (bridge) {
                const next = await bridge.mergery(action);
                setView(next);
                setAudienceReview(next.audienceReview);
                setSelectedAudiences(
                    action.type === 'review-audiences' ? (next.audienceReview?.changes.map(({ id }) => id) ?? []) : [],
                );

                if (action.type === 'connect') {
                    setSelected(next.pairings.find(({ id }) => id === action.id)?.id ?? next.pairings.at(-1)?.id);
                }
            }

            setEditor(undefined);

            if (action.type === 'configure' || action.type === 'connect' || action.type === 'disconnect') {
                setModelDraft(undefined);
            }
        } catch (failure) {
            setError(failure instanceof Error ? failure.message : 'Mergery could not complete the action.');
        } finally {
            setPending(undefined);
        }
    }

    if (!bridge) {
        return <p>Mergery is available in the desktop app.</p>;
    }

    const status = view?.pairings.find(({ id }) => id === selected) ?? view?.pairings[0];
    const editing = editor !== undefined;
    const selection = modelDraft && modelDraft.pairingId === status?.id ? modelDraft : status;
    const missingModel =
        selection?.modelId && !models.some(({ id, hasApiKey }) => id === selection.modelId && hasApiKey);
    const missingRouter = selection?.routerId && !routers.some(({ id }) => id === selection.routerId);
    const connected = status !== undefined && editor !== 'add';
    const badge = status && STATUS[status.state];
    const canResume = status?.enabled && status.state === 'error';
    const busy = pending !== undefined;

    function verifyPairing(event: SubmitEvent<HTMLFormElement>) {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        const field = (name: string) => {
            const value = fields.get(name);

            return typeof value === 'string' ? value : '';
        };

        void send({
            type: 'connect',
            id: editor === 'change' ? status?.id : undefined,
            key: field('key').trim(),
            space: field('space').trim(),
            username: field('username'),
            password: field('password'),
        });
    }

    return (
        <div className="htp-mergery-settings">
            {view && !view.storageError && (
                <section className="htp-mergery-card" aria-label="Global Mergery instructions">
                    <h3 className="htp-settings__title">Global Mergery instructions</h3>
                    <p className="htp-text-muted">Apply to every Mergery pairing alongside its private instructions.</p>
                    <form
                        className="htp-mergery-form"
                        onSubmit={(event) => {
                            event.preventDefault();
                            const instructions = new FormData(event.currentTarget).get('globalInstructions');

                            if (typeof instructions === 'string') {
                                void send({ type: 'configure-global', instructions });
                            }
                        }}
                    >
                        <label className="htp-mergery-instructions">
                            Instructions for all Mergery agents
                            <textarea
                                className="cyber-input cyber-input--sm"
                                name="globalInstructions"
                                rows={5}
                                maxLength={MERGERY_INSTRUCTIONS_LIMIT}
                                defaultValue={view.globalInstructions}
                                disabled={busy}
                            />
                        </label>
                        <div>
                            <button type="submit" className="cyber-btn cyber-btn--sm" disabled={busy}>
                                Save global instructions
                            </button>
                        </div>
                    </form>
                </section>
            )}
            <section className="htp-mergery-card" aria-label="Mergery connection">
                <header className="htp-mergery-heading">
                    <div>
                        <h3 className="htp-settings__title">Connection</h3>
                        <p className="htp-text-muted">{new URL(MERGERY_ORIGIN).hostname}</p>
                    </div>
                    <div role="status">
                        {badge && editor !== 'add' && (
                            <span className={`cyber-badge cyber-badge--sm cyber-badge--${badge.tone}`}>
                                {badge.label}
                            </span>
                        )}
                        {!view && !loadError && <span className="htp-text-muted">Loading…</span>}
                    </div>
                </header>
                {loadError && (
                    <p className="cyber-alert cyber-alert--warning" role="alert">
                        Could not load Mergery status.
                    </p>
                )}
                {editor !== 'add' && status?.detail && (
                    <p className="cyber-alert cyber-alert--warning" role="status">
                        {status.detail}
                    </p>
                )}
                {view?.storageError && (
                    <div className="cyber-alert cyber-alert--warning">
                        <p role="alert">{view.storageError}</p>
                        <button
                            type="button"
                            className="cyber-btn cyber-btn--sm"
                            disabled={busy}
                            onClick={() => {
                                setResetConfirmation('');
                                void send({ type: 'retry-storage' });
                            }}
                        >
                            Retry secure storage
                        </button>
                        <details>
                            <summary>Reset saved Mergery pairings</summary>
                            <p>
                                Reset removes stored pairings and reply drafts. You’ll need to connect each agent again.
                            </p>
                            <label>
                                Type RESET to confirm
                                <input
                                    className="cyber-input"
                                    value={resetConfirmation}
                                    disabled={busy}
                                    onChange={(event) => setResetConfirmation(event.currentTarget.value)}
                                />
                            </label>
                            <button
                                type="button"
                                className="cyber-btn cyber-btn--sm"
                                disabled={busy || resetConfirmation !== 'RESET'}
                                onClick={() => {
                                    setResetConfirmation('');
                                    void send({ type: 'reset-storage', text: resetConfirmation });
                                }}
                            >
                                Delete stored Mergery pairings
                            </button>
                        </details>
                    </div>
                )}
                {view && view.pairings.length > 0 && (
                    <div className="htp-mergery-fields">
                        <button
                            type="button"
                            className="cyber-btn cyber-btn--sm"
                            disabled={busy}
                            onClick={() => {
                                void send({ type: 'review-audiences' });
                            }}
                        >
                            Check reader changes for all pairings
                        </button>
                        {audienceReview && (
                            <div className="cyber-alert" role="status">
                                {audienceReview.changes.length === 0 && <p>No reader changes found.</p>}
                                {audienceReview.changes.map(({ id, agent, space, before, after }) => (
                                    <div key={id}>
                                        <label>
                                            <input
                                                type="checkbox"
                                                checked={selectedAudiences.includes(id)}
                                                disabled={busy}
                                                onChange={(event) => {
                                                    const checked = event.currentTarget.checked;
                                                    setSelectedAudiences((ids) =>
                                                        checked ? [...ids, id] : ids.filter((entry) => entry !== id),
                                                    );
                                                }}
                                            />
                                            {agent} · {space}
                                        </label>
                                        <p>
                                            Previously approved readers:{' '}
                                            {before.map(({ name, id }) => name + ' (' + id + ')').join(', ') || 'None'}
                                        </p>
                                        <p>
                                            Current readers:{' '}
                                            {after.map(({ name, id }) => name + ' (' + id + ')').join(', ') || 'None'}
                                        </p>
                                    </div>
                                ))}
                                {audienceReview.unavailable.map(({ id, agent, space, reason }) => (
                                    <p key={id}>
                                        {agent} · {space}. {reason}
                                    </p>
                                ))}
                                {audienceReview.changes.length > 0 && (
                                    <button
                                        type="button"
                                        className="cyber-btn cyber-btn--sm"
                                        disabled={busy || selectedAudiences.length === 0}
                                        onClick={() => {
                                            void send({
                                                type: 'confirm-audiences',
                                                token: audienceReview.token,
                                                ids: selectedAudiences,
                                            });
                                        }}
                                    >
                                        Confirm selected reader changes
                                    </button>
                                )}
                            </div>
                        )}
                    </div>
                )}
                {view && view.pairings.length > 0 && (
                    <div className="htp-mergery-fields">
                        <label>
                            Paired agent
                            <select
                                className="cyber-select cyber-select--sm"
                                value={status?.id}
                                disabled={busy}
                                onChange={(event) => {
                                    setSelected(event.currentTarget.value);
                                    setModelDraft(undefined);
                                    setEditor(undefined);
                                    setError('');
                                }}
                            >
                                {view.pairings.map((pairing) => (
                                    <option key={pairing.id} value={pairing.id}>
                                        {pairing.agent} · {pairing.space}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <div className="htp-mergery-add">
                            <button
                                type="button"
                                className="cyber-btn cyber-btn--sm"
                                disabled={busy || editing}
                                onClick={() => setEditor('add')}
                            >
                                Add agent
                            </button>
                        </div>
                    </div>
                )}
                {view && (!connected || editing) && (
                    <form onSubmit={verifyPairing}>
                        <fieldset className="htp-mergery-form" disabled={busy}>
                            <p className="htp-text-muted">
                                Get an agent pairing key from <strong>Workspace tools → Manage agents</strong> in
                                Mergery.
                            </p>
                            <div className="htp-mergery-fields">
                                <label>
                                    Agent pairing key
                                    <input
                                        className="cyber-input cyber-input--sm"
                                        name="key"
                                        type="password"
                                        autoComplete="off"
                                        spellCheck={false}
                                        required
                                    />
                                </label>
                                <label>
                                    Private space ID
                                    <input
                                        className="cyber-input cyber-input--sm"
                                        name="space"
                                        autoComplete="off"
                                        spellCheck={false}
                                        placeholder="Shared workspace if empty"
                                    />
                                </label>
                            </div>
                            <details className="htp-mergery-vip">
                                <summary>
                                    VIP sign-in <span className="htp-text-muted">· If required</span>
                                </summary>
                                <div className="htp-mergery-fields">
                                    <label>
                                        VIP username
                                        <input
                                            className="cyber-input cyber-input--sm"
                                            name="username"
                                            autoComplete="off"
                                        />
                                    </label>
                                    <label>
                                        VIP password
                                        <input
                                            className="cyber-input cyber-input--sm"
                                            name="password"
                                            type="password"
                                            autoComplete="off"
                                        />
                                    </label>
                                </div>
                            </details>
                            <div className="htp-row htp-row--wrap">
                                <button type="submit" className="cyber-btn cyber-btn--sm cyber-btn--filled">
                                    Verify pairing
                                </button>
                                {editing && (
                                    <button
                                        type="button"
                                        className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                                        onClick={() => setEditor(undefined)}
                                    >
                                        Cancel
                                    </button>
                                )}
                            </div>
                        </fieldset>
                    </form>
                )}
                {connected && !editing && (
                    <div className="htp-row htp-row--wrap">
                        <button
                            type="button"
                            className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                            disabled={busy}
                            onClick={() => setEditor('change')}
                        >
                            Change pairing
                        </button>
                        <button
                            type="button"
                            className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                            disabled={busy}
                            onClick={() => {
                                void send({ type: 'disconnect', id: status.id });
                            }}
                        >
                            Disconnect
                        </button>
                    </div>
                )}
            </section>

            {connected && (
                <section className="htp-mergery-card" aria-label="Automatic replies">
                    <h3 className="htp-settings__title">Listening and sessions</h3>
                    <p className="htp-text-muted">
                        Watch General mentions and thread assignments. Session tools follow Agent → Permissions.
                    </p>
                    <form
                        key={`${status.id}:${status.modeId}:${status.workspacePath}:${status.autoApprove}:${status.autoPublish}`}
                        onSubmit={(event) => {
                            event.preventDefault();
                            const fields = new FormData(event.currentTarget);
                            const instructions = fields.get('instructions');
                            const assignmentPrompt = fields.get('assignmentPrompt');

                            if (missingModel || missingRouter) {
                                setError('Choose an available model or router, or use the Harness default.');

                                return;
                            }

                            const workspacePath = fields.get('workspace');
                            const modeId = MERGERY_MODES.find(({ id }) => id === fields.get('mode'))?.id;

                            if (
                                typeof workspacePath === 'string' &&
                                typeof instructions === 'string' &&
                                typeof assignmentPrompt === 'string' &&
                                modeId
                            ) {
                                const preferences: MergeryPreferences = {
                                    modelId: selection?.modelId ?? '',
                                    routerId: selection?.routerId,
                                    modeId,
                                    workspacePath,
                                    autoApprove: fields.get('requestApproval') === 'auto',
                                    autoPublish: fields.get('replyApproval') === 'auto',
                                    assignmentPrompt,
                                    instructions,
                                };

                                void send({ type: 'configure', id: status.id, preferences });
                            }
                        }}
                    >
                        <fieldset
                            className="htp-mergery-form"
                            disabled={
                                busy || editing || status.job?.stage === 'working' || status.job?.stage === 'input'
                            }
                        >
                            <div className="htp-mergery-fields">
                                <label>
                                    Workspace
                                    <select
                                        name="workspace"
                                        className="cyber-select cyber-select--sm"
                                        defaultValue={status.workspacePath}
                                    >
                                        <option value={MERGERY_SCRATCH_WORKSPACE}>Mergery Scratch</option>
                                        <option value="">Quick Chat</option>
                                        {status.workspacePath &&
                                            status.workspacePath !== MERGERY_SCRATCH_WORKSPACE &&
                                            !workspaces.some(
                                                ({ path, trusted }) => path === status.workspacePath && trusted,
                                            ) && (
                                                <option value={status.workspacePath}>
                                                    {status.workspacePath} (unavailable)
                                                </option>
                                            )}
                                        {workspaces
                                            .filter(({ trusted }) => trusted)
                                            .map(({ name, path }) => (
                                                <option key={path} value={path}>
                                                    {name}
                                                </option>
                                            ))}
                                    </select>
                                </label>
                                <div className="htp-mergery-model" role="group" aria-label="Model">
                                    <span>Model</span>
                                    <ModelPicker
                                        models={models}
                                        value={selection?.modelId}
                                        routers={routers}
                                        routerId={selection?.routerId}
                                        defaultModelId={app.state.defaultModelId}
                                        emptyLabel={missingModel ? 'Model unavailable' : 'Harness default'}
                                        defaultOptionLabel="Harness default"
                                        onSelectDefault={() => setModelDraft({ pairingId: status.id, modelId: '' })}
                                        onSelect={(modelId) => setModelDraft({ pairingId: status.id, modelId })}
                                        onSelectRouter={(routerId) =>
                                            setModelDraft({ pairingId: status.id, modelId: '', routerId })
                                        }
                                        disabled={busy || editing}
                                    />
                                </div>
                                <label>
                                    Agent mode
                                    <select
                                        name="mode"
                                        className="cyber-select cyber-select--sm"
                                        defaultValue={status.modeId}
                                    >
                                        {MERGERY_MODES.map(({ id, label }) => (
                                            <option key={id} value={id}>
                                                {label}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                                <label>
                                    Request approval
                                    <select
                                        name="requestApproval"
                                        className="cyber-select cyber-select--sm"
                                        defaultValue={status.autoApprove ? 'auto' : 'manual'}
                                        aria-describedby="mergery-approval-help"
                                    >
                                        <option value="manual">Review before starting</option>
                                        <option value="auto">Auto-approve new requests</option>
                                    </select>
                                </label>
                                <label>
                                    Reply approval
                                    <select
                                        name="replyApproval"
                                        className="cyber-select cyber-select--sm"
                                        defaultValue={status.autoPublish ? 'auto' : 'manual'}
                                    >
                                        <option value="manual">Review before publishing</option>
                                        <option value="auto">Publish replies automatically</option>
                                    </select>
                                </label>
                            </div>
                            <p className="htp-text-muted" id="mergery-approval-help">
                                Auto-approval starts sessions for new direct requests. Delegated and recovered requests
                                still need review.
                            </p>
                            {(Boolean(missingModel) || Boolean(missingRouter)) && (
                                <p className="htp-text-muted">
                                    Saved {missingRouter ? 'router' : 'model'}{' '}
                                    {selection?.routerId ?? selection?.modelId ?? ''} is currently unavailable.
                                </p>
                            )}
                            <label className="htp-mergery-instructions">
                                Assignment prompt
                                <textarea
                                    className="cyber-input cyber-input--sm"
                                    name="assignmentPrompt"
                                    rows={4}
                                    maxLength={MERGERY_INSTRUCTIONS_LIMIT}
                                    defaultValue={status.assignmentPrompt}
                                />
                            </label>
                            <label className="htp-mergery-instructions">
                                Private agent instructions
                                <textarea
                                    className="cyber-input cyber-input--sm"
                                    name="instructions"
                                    rows={5}
                                    maxLength={MERGERY_INSTRUCTIONS_LIMIT}
                                    defaultValue={status.instructions}
                                    aria-describedby="mergery-instructions-help"
                                    placeholder="What this agent should handle, which requests to escalate, and how to reply"
                                />
                            </label>
                            <p className="htp-text-muted" id="mergery-instructions-help">
                                Used by this pairing’s model. Request, tool, and publication approvals still follow
                                their settings.
                            </p>
                            <div>
                                <button type="submit" className="cyber-btn cyber-btn--sm">
                                    Save agent settings
                                </button>
                            </div>
                        </fieldset>
                    </form>
                    <div className="htp-mergery-readers">
                        <strong>Who can read replies</strong>
                        {status.readers.length ? (
                            <ul aria-label="Readers">
                                {status.readers.map((reader, index) => (
                                    <li key={`${index}:${reader}`}>{reader}</li>
                                ))}
                            </ul>
                        ) : (
                            <p className="htp-text-muted">No readers listed.</p>
                        )}
                    </div>
                    <div className="htp-row htp-row--wrap">
                        {(!status.enabled || canResume) && (
                            <button
                                type="button"
                                className="cyber-btn cyber-btn--sm cyber-btn--filled"
                                disabled={busy || editing}
                                onClick={() => {
                                    void send({ type: 'enable', id: status.id });
                                }}
                            >
                                {canResume ? 'Resume listening' : 'Start listening'}
                            </button>
                        )}
                        {status.enabled && (
                            <button
                                type="button"
                                className="cyber-btn cyber-btn--sm"
                                disabled={busy}
                                onClick={() => {
                                    void send({ type: 'pause', id: status.id });
                                }}
                            >
                                Pause listening
                            </button>
                        )}
                    </div>
                </section>
            )}

            {connected && status.job && (
                <section className="htp-mergery-card" aria-label="Mergery request">
                    <h3 className="htp-settings__title">{status.job.source} request</h3>
                    <p className="htp-mergery-message">{status.job.text}</p>
                    {status.job.stage === 'review' && (
                        <p>Approve privately to start a Harness session with the selected workspace and tools.</p>
                    )}
                    {status.enabled && status.job.stage === 'review' && (
                        <ReplyRecovery
                            key={`${status.id}:${status.job.id}`}
                            app={app}
                            job={status.job}
                            workspaces={workspaces}
                            disabled={busy}
                            onPrepare={(text) => {
                                if (status.job) {
                                    void send({ type: 'prepare-reply', id: status.id, requestId: status.job.id, text });
                                }
                            }}
                        />
                    )}
                    {status.job.stage === 'working' && <p role="status">Working in Harness.</p>}
                    {status.job.stage === 'input' && (
                        <p role="status">Open the Harness session to answer a question or review a tool approval.</p>
                    )}
                    {status.job.stage === 'sharing' && (
                        <>
                            <h4>Reply for {status.space}</h4>
                            <div className="htp-mergery-message">{status.job.draft}</div>
                        </>
                    )}
                    <div className="htp-row htp-row--wrap">
                        {status.job.sessionId && (
                            <button
                                type="button"
                                className="cyber-btn cyber-btn--sm"
                                onClick={() => app.selectSession(status.job?.sessionId)}
                            >
                                Open Harness session
                            </button>
                        )}
                        {status.enabled && status.job.stage === 'review' && (
                            <button
                                type="button"
                                className="cyber-btn cyber-btn--sm cyber-btn--filled"
                                disabled={busy}
                                onClick={() => {
                                    void send({ type: 'run', id: status.id, requestId: status.job!.id });
                                }}
                            >
                                Approve and run
                            </button>
                        )}
                        {status.enabled && status.job.stage === 'sharing' && (
                            <button
                                type="button"
                                className="cyber-btn cyber-btn--sm cyber-btn--filled"
                                disabled={busy}
                                onClick={() => {
                                    void send({ type: 'publish', id: status.id, requestId: status.job!.id });
                                }}
                            >
                                Publish reply
                            </button>
                        )}
                        {status.enabled && (status.job.stage === 'review' || status.job.stage === 'sharing') && (
                            <button
                                type="button"
                                className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                                disabled={busy}
                                onClick={() => {
                                    void send({ type: 'skip', id: status.id, requestId: status.job!.id });
                                }}
                            >
                                Skip
                            </button>
                        )}
                    </div>
                </section>
            )}
            {pending && (
                <p role="status" className="htp-text-muted">
                    {PENDING[pending]}
                </p>
            )}
            {error && (
                <p role="alert" className="cyber-alert cyber-alert--warning">
                    {error}
                </p>
            )}
        </div>
    );
}
