import { useEffect, useState } from 'react';
import type { WorkspaceInfo } from '../../shared/protocol';
import type {
    TelegramDeliveryDiagnosticReason,
    TelegramDeliveryFailureReason,
    TelegramSettingsView,
} from '../../shared/telegram';
import type { SettingsChoice, TelegramSettingsHost } from '../plugins/settings-hosts';

const STATUS: Record<TelegramSettingsView['status'], string> = {
    off: 'Off',
    starting: 'Connecting…',
    polling: 'Polling for messages',
    error: 'Connection failed',
};

const FAILURE_REASON: Readonly<Record<TelegramDeliveryFailureReason, string>> = {
    permanent: 'Telegram rejected the reply',
    exhausted: 'Delivery attempts exhausted',
    ambiguous: 'Delivery could not be confirmed',
};

const DIAGNOSTIC_REASON: Readonly<Record<TelegramDeliveryDiagnosticReason, string>> = {
    timeout: 'The request timed out.',
    'connect-timeout': 'The connection to Telegram timed out.',
    'response-timeout': 'The Telegram response timed out.',
    dns: 'A DNS lookup failed while contacting Telegram.',
    'connection-refused': 'A network connection was refused.',
    'connection-reset': 'The connection was interrupted.',
    'network-unreachable': 'The network was unreachable.',
    socket: 'The connection closed before delivery could be confirmed.',
    tls: 'A TLS connection or certificate check failed.',
    'transport-aborted': 'The transport interrupted the request.',
    'transport-multiple': 'Multiple network connection failures occurred.',
    transport: 'A network transport error occurred.',
    'invalid-json': 'Telegram returned a response that could not be parsed.',
    'unexpected-response': 'Telegram returned an unexpected response.',
    'rate-limited': 'Telegram rate-limited the request.',
    'server-rejected': 'Telegram explicitly rejected the request with a server error.',
};

export function TelegramSettingsForm({
    host,
    workspaces,
}: {
    readonly host: TelegramSettingsHost;
    readonly workspaces: WorkspaceInfo[];
}): React.ReactNode {
    const [settings, setSettings] = useState<TelegramSettingsView>();
    const [botToken, setBotToken] = useState('');
    const [senderText, setSenderText] = useState('');
    const [modes, setModes] = useState<SettingsChoice[]>([]);
    const [saving, setSaving] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const target = settings?.workspacePath;
    const useScratch = target !== undefined && target === settings?.scratchWorkspacePath;
    const targetOpen = useScratch || target === '' || workspaces.some((workspace) => workspace.path === target);
    useEffect(() => {
        let current = true;
        void host.loadSettings().then(
            (loaded) => {
                if (current) {
                    setSettings(loaded);
                    setSenderText(loaded.senderIds.join(', '));
                }
            },
            (error: unknown) => {
                if (current) {
                    host.reportError(error, 'Loading Telegram settings');
                }
            },
        );

        return () => {
            current = false;
        };
    }, [host]);
    useEffect(() => {
        if (target === undefined || !targetOpen) {
            return undefined;
        }

        let current = true;
        const availableModes = useScratch ? host.listScratchModes() : host.listModes(target || undefined);

        void availableModes.then(
            (loaded) => {
                if (current) {
                    setModes(loaded);
                }
            },
            (error: unknown) => {
                if (current) {
                    host.reportError(error, 'Loading Telegram agents');
                }
            },
        );

        return () => {
            current = false;
        };
    }, [host, target, targetOpen, useScratch]);

    if (!settings) {
        return null;
    }

    const { enabled, workspacePath, scratchWorkspacePath, modeId, status, error, tokenConfigured, deliveryFailures } =
        settings;
    const save = async (token?: string): Promise<void> => {
        setSaving(true);

        try {
            const saved = await host.saveSettings({
                enabled: token === '' ? false : enabled,
                senderIds: senderText.split(/[,\s]+/u).filter(Boolean),
                workspacePath,
                modeId,
                botToken: token,
            });

            setSettings(saved);
            setSenderText(saved.senderIds.join(', '));
            setBotToken('');
        } catch (failure) {
            host.reportError(failure, 'Saving Telegram settings');
        } finally {
            setSaving(false);
        }
    };
    const refreshStatus = async (): Promise<void> => {
        setRefreshing(true);

        try {
            const loaded = await host.loadSettings();
            setSettings(
                (current) =>
                    current && {
                        ...current,
                        status: loaded.status,
                        error: loaded.error,
                        deliveryFailures: loaded.deliveryFailures,
                    },
            );
        } catch (failure) {
            host.reportError(failure, 'Refreshing Telegram status');
        } finally {
            setRefreshing(false);
        }
    };
    const copyReply = async (message: string): Promise<void> => {
        try {
            await host.copyReply(message);
        } catch (failure) {
            host.reportError(failure, 'Copying the Telegram reply');
        }
    };

    return (
        <form
            onSubmit={(event) => {
                event.preventDefault();
                void save(botToken || undefined);
            }}
        >
            <fieldset className="htp-telegram-fields" disabled={saving || refreshing}>
                <label className="cyber-checkbox">
                    <input
                        type="checkbox"
                        checked={enabled}
                        onChange={(event) => setSettings({ ...settings, enabled: event.currentTarget.checked })}
                    />
                    <span className="cyber-checkbox__box" aria-hidden="true" />
                    <span className="cyber-checkbox__label">Accept tasks from Telegram</span>
                </label>
                <p className="htp-text-muted">
                    Each allowed user has their own conversation. Send /new to start over. Approve or deny tool requests
                    in Telegram or the desktop app.
                </p>
                <label>
                    Bot token
                    <input
                        className="cyber-input cyber-input--sm"
                        type="password"
                        autoComplete="off"
                        value={botToken}
                        placeholder={tokenConfigured ? 'Token saved' : 'Token from BotFather'}
                        onChange={(event) => setBotToken(event.currentTarget.value)}
                    />
                </label>
                <label>
                    Allowed Telegram user IDs
                    <input
                        className="cyber-input cyber-input--sm"
                        placeholder="Comma-separated IDs"
                        value={senderText}
                        onChange={(event) => setSenderText(event.currentTarget.value)}
                    />
                </label>
                <label>
                    Workspace
                    <select
                        className="cyber-select cyber-select--sm"
                        value={workspacePath}
                        onChange={(event) => {
                            setModes([]);
                            setSettings({ ...settings, workspacePath: event.currentTarget.value, modeId: 'build' });
                        }}
                    >
                        <option value={scratchWorkspacePath}>Scratch Workspace</option>
                        <option value="">Quick Chat</option>
                        {!targetOpen && <option value={workspacePath}>{workspacePath} (closed)</option>}
                        {workspaces
                            .filter((workspace) => workspace.path !== scratchWorkspacePath)
                            .map((workspace) => (
                                <option key={workspace.path} value={workspace.path}>
                                    {workspace.name}
                                </option>
                            ))}
                    </select>
                </label>
                {useScratch && (
                    <p className="htp-text-muted">
                        Scratch opens automatically and can run tools across projects. Use Agent mode for shell
                        commands.
                    </p>
                )}
                <label>
                    Agent or mode
                    <select
                        className="cyber-select cyber-select--sm"
                        value={modeId}
                        disabled={!targetOpen}
                        onChange={(event) => setSettings({ ...settings, modeId: event.currentTarget.value })}
                    >
                        {!modes.some((mode) => mode.id === modeId) && (
                            <option value={modeId}>{modeId === 'build' ? 'Agent' : modeId}</option>
                        )}
                        {modes.map((mode) => (
                            <option key={mode.id} value={mode.id}>
                                {mode.name}
                            </option>
                        ))}
                    </select>
                </label>
                <div className="htp-row htp-row--wrap">
                    <button type="submit" className="cyber-btn cyber-btn--sm">
                        Save Telegram settings
                    </button>
                    {tokenConfigured && (
                        <button
                            type="button"
                            className="cyber-btn cyber-btn--ghost cyber-btn--sm"
                            onClick={() => {
                                void save('');
                            }}
                        >
                            Remove bot token
                        </button>
                    )}
                    <span role="status" className="htp-text-muted">
                        {error ?? STATUS[status]}
                    </span>
                </div>
                <section className="htp-telegram-failures" aria-label="Failed Telegram replies">
                    <div className="htp-row htp-row--wrap">
                        <h3 className="htp-settings__title">Failed replies</h3>
                        <button
                            type="button"
                            className="cyber-btn cyber-btn--ghost cyber-btn--sm"
                            onClick={() => {
                                void refreshStatus();
                            }}
                        >
                            Refresh
                        </button>
                    </div>
                    {deliveryFailures?.length ? (
                        <>
                            <p className="htp-text-muted">
                                Replies are kept until the app restarts. Check the Telegram conversation for any
                                delivered text before resending.
                            </p>
                            {deliveryFailures.toReversed().map(({ id, threadId, message, reason, diagnostic }) => (
                                <details key={id}>
                                    <summary>
                                        {FAILURE_REASON[reason]} · {threadId}
                                    </summary>
                                    {diagnostic && (
                                        <p className="htp-text-muted">
                                            {DIAGNOSTIC_REASON[diagnostic.reason]}
                                            {diagnostic.retryAfterSeconds !== undefined &&
                                                ` Requested retry delay: ${diagnostic.retryAfterSeconds} seconds.`}
                                            {diagnostic.invalidRetryAfter &&
                                                ' The retry delay was invalid; no further automatic retry was attempted.'}
                                        </p>
                                    )}
                                    <pre className="htp-telegram-reply">{message}</pre>
                                    <button
                                        type="button"
                                        className="cyber-btn cyber-btn--ghost cyber-btn--sm"
                                        onClick={() => {
                                            void copyReply(message);
                                        }}
                                    >
                                        Copy reply
                                    </button>
                                </details>
                            ))}
                        </>
                    ) : (
                        <p className="htp-text-muted">No failed replies.</p>
                    )}
                </section>
            </fieldset>
        </form>
    );
}
