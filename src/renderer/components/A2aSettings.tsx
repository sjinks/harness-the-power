import { type ReactNode, useEffect, useState } from 'react';
import type { A2aSettingsView, A2aStatus } from '../../shared/a2a';
import type { AgentInfo, WorkspaceInfo } from '../../shared/protocol';
import type { AppController } from '../state/controller';
import { Store, useStore } from '../state/store';

const SERVICE_STATUS: Record<A2aStatus['status'], { label: string; tone: string }> = {
    closed: { label: 'Closed', tone: 'chrome' },
    error: { label: 'Error', tone: 'magenta' },
    ready: { label: 'Ready', tone: 'green' },
    off: { label: 'Off', tone: 'chrome' },
};

interface CallerIssuanceState {
    pending: boolean;
    token: string;
    refreshedSettings?: A2aSettingsView;
}

// Keep secrets outside persisted app state, but retain them across settings-tab unmounts.
const callerIssuances = new WeakMap<AppController, Store<CallerIssuanceState>>();

function callerIssuanceFor(app: AppController): Store<CallerIssuanceState> {
    let issuance = callerIssuances.get(app);

    if (!issuance) {
        issuance = new Store<CallerIssuanceState>({ pending: false, token: '' });
        callerIssuances.set(app, issuance);
    }

    return issuance;
}

function A2aCheckbox({
    checked,
    onChange,
    children,
}: {
    readonly checked: boolean;
    readonly onChange: (checked: boolean) => void;
    readonly children: ReactNode;
}): React.ReactNode {
    return (
        <label className="cyber-checkbox">
            <input type="checkbox" checked={checked} onChange={(event) => onChange(event.currentTarget.checked)} />
            <span className="cyber-checkbox__box" aria-hidden="true" />
            <span className="cyber-checkbox__label">{children}</span>
        </label>
    );
}

export function A2aSettings({
    app,
    workspaces,
}: {
    readonly app: AppController;
    readonly workspaces: WorkspaceInfo[];
}): React.ReactNode {
    const [settings, setSettings] = useState<A2aSettingsView>();
    const [enabled, setEnabled] = useState(false);
    const [requireAuthentication, setRequireAuthentication] = useState(true);
    const [workspacePath, setWorkspacePath] = useState('');
    const [internalAgentId, setInternalAgentId] = useState('');
    const [agentLoad, setAgentLoad] = useState<{
        workspacePath: string;
        agents: AgentInfo[];
        failed: boolean;
    }>();
    const [publicationId, setPublicationId] = useState('');
    const [publicationName, setPublicationName] = useState('');
    const [callerName, setCallerName] = useState('');
    const [agentIds, setAgentIds] = useState<string[]>([]);
    const issuance = callerIssuanceFor(app);
    const { token, pending } = useStore(issuance);
    const [actionBusy, setBusy] = useState(false);
    const [resetConfirmation, setResetConfirmation] = useState('');
    const busy = actionBusy || pending;

    useEffect(() => {
        let current = true;
        let initialized = false;
        let previousSettings = issuance.state.refreshedSettings;
        const unsubscribe = issuance.subscribe(() => {
            const refreshed = issuance.state.refreshedSettings;

            if (refreshed && refreshed !== previousSettings) {
                previousSettings = refreshed;
                // A completed issuance supersedes any older mount-time settings request.
                current = false;
                setSettings(refreshed);

                if (!initialized) {
                    setEnabled(refreshed.enabled);
                    setRequireAuthentication(refreshed.requireAuthentication);
                    initialized = true;
                }
            }
        });

        void app.api.a2aSettings().then(
            (loaded) => {
                if (current) {
                    initialized = true;
                    setSettings(loaded);
                    setEnabled(loaded.enabled);
                    setRequireAuthentication(loaded.requireAuthentication);
                }
            },
            (error: unknown) => {
                if (current) {
                    app.fail(error, 'Loading A2A settings');
                }
            },
        );

        return () => {
            current = false;
            unsubscribe();
        };
    }, [app, issuance]);

    useEffect(() => {
        if (!workspacePath) {
            return undefined;
        }

        let current = true;
        void app.api.customizations(workspacePath).then(
            (loaded) => {
                if (current) {
                    const agents = loaded.agents.filter((agent) => !agent.error && !agent.disabledByUser);
                    setAgentLoad({ workspacePath, agents, failed: false });
                    setInternalAgentId((selected) => (agents.some((agent) => agent.id === selected) ? selected : ''));
                }
            },
            (error: unknown) => {
                if (current) {
                    setAgentLoad({ workspacePath, agents: [], failed: true });
                    setInternalAgentId('');
                    app.fail(error, 'Loading HtP agents');
                }
            },
        );

        return () => {
            current = false;
        };
    }, [app, workspacePath]);

    const tokenPanel = token ? (
        <div className="htp-a2a-token htp-a2a-fields" role="status">
            <p>Copy this token before dismissing it. It remains available here until dismissed or the app closes.</p>
            <code>{token}</code>
            <button
                className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                type="button"
                onClick={() => issuance.set({ token: '' })}
            >
                Dismiss token
            </button>
        </div>
    ) : null;

    if (!settings) {
        return tokenPanel;
    }

    const run = async (
        action: () => Promise<A2aStatus>,
        context: string,
        reconcileConfiguration = false,
    ): Promise<void> => {
        setBusy(true);

        try {
            try {
                const status = await action();
                setSettings((current) => current && { ...current, ...status });
            } catch (error) {
                app.fail(error, context);

                if (!reconcileConfiguration) {
                    return;
                }
            }

            const refreshed = await app.api.a2aSettings();
            setSettings(refreshed);

            if (reconcileConfiguration) {
                setEnabled(refreshed.enabled);
                setRequireAuthentication(refreshed.requireAuthentication);
            }
        } catch (error) {
            app.fail(error, context);
        } finally {
            setBusy(false);
        }
    };

    const createCaller = async (): Promise<void> => {
        if (issuance.state.pending || issuance.state.token) {
            return;
        }

        issuance.set({ pending: true });

        try {
            const publishedIds = agentIds.filter((id) =>
                settings.publications.some((publication) => publication.id === id),
            );
            const issued = await app.api.issueA2aCaller({ name: callerName, agentIds: publishedIds });
            issuance.set({ token: issued.token });
            setCallerName('');
            setAgentIds([]);
            const refreshed = await app.api.a2aSettings();
            issuance.set({ refreshedSettings: refreshed });
        } catch (error) {
            app.fail(error, 'Creating A2A caller');
        } finally {
            issuance.set({ pending: false });
        }
    };

    const trusted = workspaces.filter((workspace) => workspace.trusted && workspace.name.trim());
    const status = SERVICE_STATUS[settings.status];
    const agentsLoaded = agentLoad?.workspacePath === workspacePath;
    const agents = agentsLoaded ? agentLoad.agents : [];
    const selectedAgentId = agents.some((agent) => agent.id === internalAgentId) ? internalAgentId : '';

    return (
        <div className="htp-a2a-settings">
            <section className="htp-settings__section htp-a2a-section" aria-label="A2A service">
                <h3 className="htp-settings__title">A2A service</h3>
                <p className="htp-text-muted">Loopback only. Remote access and TLS are not supported.</p>
                <div className="htp-row htp-row--wrap" role="status" aria-label="A2A service status">
                    <span className={`cyber-badge cyber-badge--sm cyber-badge--${status.tone}`}>{status.label}</span>
                    {settings.url && <code>{settings.url}</code>}
                </div>
                {settings.storageUnavailable && (
                    <div className="cyber-alert cyber-alert--warning" role="alert">
                        <p>
                            A2A storage is unavailable. Conversation deletion is blocked even when A2A is disabled.
                            Repair the storage and save settings to retry, or explicitly reset it below.
                        </p>
                        <p>
                            Reset archives the old storage and removes all active A2A publications, caller credentials,
                            tasks, and retry history. Local conversations are not removed. A2A remains disabled.
                        </p>
                        <form
                            onSubmit={(event) => {
                                event.preventDefault();
                                void run(
                                    () => app.api.resetA2aStorage(resetConfirmation),
                                    'Resetting A2A storage',
                                    true,
                                );
                            }}
                        >
                            <label>
                                Type RESET A2A STORAGE to confirm
                                <input
                                    value={resetConfirmation}
                                    onChange={(event) => setResetConfirmation(event.target.value)}
                                    disabled={busy}
                                    autoComplete="off"
                                />
                            </label>
                            <button
                                className="cyber-btn cyber-btn--sm"
                                type="submit"
                                disabled={busy || resetConfirmation !== 'RESET A2A STORAGE'}
                            >
                                Reset A2A storage
                            </button>
                        </form>
                    </div>
                )}
                <form
                    onSubmit={(event) => {
                        event.preventDefault();
                        void run(
                            () => app.api.updateA2aSettings({ enabled, requireAuthentication }),
                            'Saving A2A settings',
                            true,
                        );
                    }}
                >
                    <fieldset className="htp-a2a-fields" disabled={busy}>
                        <A2aCheckbox checked={enabled} onChange={setEnabled}>
                            Enable A2A
                        </A2aCheckbox>
                        <A2aCheckbox checked={requireAuthentication} onChange={setRequireAuthentication}>
                            Require authentication
                        </A2aCheckbox>
                        {!requireAuthentication && (
                            <p className="cyber-alert cyber-alert--warning" role="alert">
                                All unauthenticated clients share task ownership and message IDs across every published
                                agent.
                            </p>
                        )}
                        <button className="cyber-btn cyber-btn--sm cyber-btn--filled" type="submit">
                            Save A2A settings
                        </button>
                    </fieldset>
                </form>
            </section>
            <section className="htp-settings__section htp-a2a-section" aria-label="Published agents">
                <h3 className="htp-settings__title">Published agents</h3>
                <p className="htp-text-muted">
                    Publish an open, named, trusted workspace explicitly. Callers can run tasks in that workspace.
                </p>
                {settings.publications.length > 0 && (
                    <ul className="htp-a2a-list" role="list">
                        {settings.publications.map((publication) => (
                            <li key={publication.id}>
                                <div>
                                    <strong>{publication.name}</strong> <code>{publication.id}</code>
                                    {!publication.available && <span className="htp-text-muted"> · Unavailable</span>}
                                    <div className="htp-text-muted">{publication.workspacePath}</div>
                                    <div className="htp-text-muted">
                                        HtP agent: {publication.internalAgentId ?? 'Workspace default'}
                                    </div>
                                </div>
                                <button
                                    className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                                    type="button"
                                    disabled={busy}
                                    onClick={() => {
                                        void run(
                                            () => app.api.unpublishA2aAgent(publication.id),
                                            'Unpublishing A2A agent',
                                        );
                                    }}
                                >
                                    Unpublish
                                </button>
                            </li>
                        ))}
                    </ul>
                )}
                <form
                    onSubmit={(event) => {
                        event.preventDefault();
                        void run(
                            () =>
                                app.api.publishA2aAgent({
                                    id: publicationId,
                                    workspacePath,
                                    name: publicationName,
                                    ...(selectedAgentId ? { internalAgentId: selectedAgentId } : {}),
                                }),
                            'Publishing A2A agent',
                        );
                    }}
                >
                    <fieldset className="htp-a2a-fields" disabled={busy}>
                        <label>
                            Trusted workspace
                            <select
                                className="cyber-select cyber-select--sm"
                                required
                                value={workspacePath}
                                onChange={(event) => {
                                    setWorkspacePath(event.currentTarget.value);
                                    setInternalAgentId('');
                                    setAgentLoad(undefined);
                                }}
                            >
                                <option value="">Select a workspace</option>
                                {trusted.map((workspace) => (
                                    <option key={workspace.path} value={workspace.path}>
                                        {workspace.name} — {workspace.path}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <label>
                            HtP agent
                            <select
                                className="cyber-select cyber-select--sm"
                                value={selectedAgentId}
                                disabled={!workspacePath || !agentsLoaded || agentLoad.failed}
                                onChange={(event) => setInternalAgentId(event.currentTarget.value)}
                            >
                                <option value="">Workspace default</option>
                                {agents.map((agent) => (
                                    <option key={agent.id} value={agent.id}>
                                        {agent.name} ({agent.id})
                                    </option>
                                ))}
                            </select>
                        </label>
                        {workspacePath && !agentsLoaded && <p className="htp-text-muted">Loading HtP agents…</p>}
                        {agentsLoaded && agentLoad.failed && (
                            <p className="cyber-alert cyber-alert--warning" role="alert">
                                HtP agents could not be loaded. Only the workspace default is available.
                            </p>
                        )}
                        <label>
                            Agent ID
                            <input
                                className="cyber-input cyber-input--sm"
                                required
                                maxLength={64}
                                pattern="[a-zA-Z0-9][a-zA-Z0-9_-]*"
                                value={publicationId}
                                onChange={(event) => setPublicationId(event.currentTarget.value)}
                            />
                        </label>
                        <label>
                            Published name
                            <input
                                className="cyber-input cyber-input--sm"
                                required
                                maxLength={120}
                                value={publicationName}
                                onChange={(event) => setPublicationName(event.currentTarget.value)}
                            />
                        </label>
                        <button className="cyber-btn cyber-btn--sm" type="submit">
                            Publish workspace
                        </button>
                    </fieldset>
                </form>
            </section>
            <section className="htp-settings__section htp-a2a-section" aria-label="Callers">
                <h3 className="htp-settings__title">Callers</h3>
                {settings.callers.length > 0 && (
                    <ul className="htp-a2a-list" role="list">
                        {settings.callers.map((caller) => (
                            <li key={caller.id}>
                                <div>
                                    <strong>{caller.name}</strong>
                                    {caller.revoked && <span className="htp-text-muted"> · Revoked</span>}
                                    <div className="htp-text-muted">{caller.agentIds.join(', ')}</div>
                                </div>
                                {!caller.revoked && (
                                    <button
                                        className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                                        type="button"
                                        disabled={busy}
                                        onClick={() => {
                                            void run(() => app.api.revokeA2aCaller(caller.id), 'Revoking A2A caller');
                                        }}
                                    >
                                        Revoke
                                    </button>
                                )}
                            </li>
                        ))}
                    </ul>
                )}
                <form
                    onSubmit={(event) => {
                        event.preventDefault();
                        void createCaller();
                    }}
                >
                    <fieldset className="htp-a2a-fields" disabled={busy || Boolean(token)}>
                        <label>
                            Caller name
                            <input
                                className="cyber-input cyber-input--sm"
                                required
                                maxLength={120}
                                value={callerName}
                                onChange={(event) => setCallerName(event.currentTarget.value)}
                            />
                        </label>
                        <fieldset className="htp-a2a-fields">
                            <legend>Allowed published agents</legend>
                            {settings.publications.length === 0 && (
                                <p className="htp-text-muted">Publish an agent to make it available to callers.</p>
                            )}
                            {settings.publications.map((publication) => (
                                <A2aCheckbox
                                    key={publication.id}
                                    checked={agentIds.includes(publication.id)}
                                    onChange={(checked) => {
                                        setAgentIds((current) =>
                                            checked
                                                ? [...current, publication.id]
                                                : current.filter((id) => id !== publication.id),
                                        );
                                    }}
                                >
                                    {publication.name} ({publication.id})
                                </A2aCheckbox>
                            ))}
                        </fieldset>
                        <button
                            className="cyber-btn cyber-btn--sm"
                            type="submit"
                            disabled={
                                !agentIds.some((id) =>
                                    settings.publications.some((publication) => publication.id === id),
                                )
                            }
                        >
                            Create caller
                        </button>
                    </fieldset>
                </form>
                {tokenPanel}
            </section>
        </div>
    );
}
