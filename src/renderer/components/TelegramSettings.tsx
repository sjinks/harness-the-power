import { useEffect, useState } from 'react';
import type { ModeInfo, WorkspaceInfo } from '../../shared/protocol';
import type { TelegramDeliveryFailureReason, TelegramSettingsView } from '../../shared/telegram';
import type { AppController } from '../state/controller';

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

export function TelegramSettingsForm({
    app,
    workspaces,
}: {
    readonly app: AppController;
    readonly workspaces: WorkspaceInfo[];
}): React.ReactNode {
    const [settings, setSettings] = useState<TelegramSettingsView>();
    const [botToken, setBotToken] = useState('');
    const [senderText, setSenderText] = useState('');
    const [modes, setModes] = useState<ModeInfo[]>([]);
    const [saving, setSaving] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const target = settings?.workspacePath;
    const useScratch = target !== undefined && target === settings?.scratchWorkspacePath;
    const targetOpen = useScratch || target === '' || workspaces.some((workspace) => workspace.path === target);
    useEffect(() => {
        let current = true;
        void app.api.telegramSettings().then(
            (loaded) => {
                if (current) {
                    setSettings(loaded);
                    setSenderText(loaded.senderIds.join(', '));
                }
            },
            (error: unknown) => {
                if (current) {
                    app.fail(error, 'Loading Telegram settings');
                }
            },
        );

        return () => {
            current = false;
        };
    }, [app]);
    useEffect(() => {
        if (target === undefined || !targetOpen) {
            return undefined;
        }

        let current = true;
        const availableModes = useScratch
            ? app.api.telegramScratchModes()
            : app.api.models(target || undefined).then((result) => result.modes);

        void availableModes.then(
            (loaded) => {
                if (current) {
                    setModes(loaded);
                }
            },
            (error: unknown) => {
                if (current) {
                    app.fail(error, 'Loading Telegram agents');
                }
            },
        );

        return () => {
            current = false;
        };
    }, [app, target, targetOpen, useScratch]);

    if (!settings) {
        return null;
    }

    const { enabled, workspacePath, scratchWorkspacePath, modeId, status, error, tokenConfigured, deliveryFailures } =
        settings;
    const save = async (token?: string): Promise<void> => {
        setSaving(true);

        try {
            const saved = await app.api.updateTelegramSettings({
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
            app.fail(failure, 'Saving Telegram settings');
        } finally {
            setSaving(false);
        }
    };
    const refreshStatus = async (): Promise<void> => {
        setRefreshing(true);

        try {
            const loaded = await app.api.telegramSettings();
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
            app.fail(failure, 'Refreshing Telegram status');
        } finally {
            setRefreshing(false);
        }
    };
    const copyReply = async (message: string): Promise<void> => {
        try {
            await (window.htp ? window.htp.copyText(message) : navigator.clipboard.writeText(message));
            app.toast('success', 'Telegram reply copied');
        } catch (failure) {
            app.fail(failure, 'Copying the Telegram reply');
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
                            {deliveryFailures.toReversed().map(({ id, threadId, message, reason }) => (
                                <details key={id}>
                                    <summary>
                                        {FAILURE_REASON[reason]} · {threadId}
                                    </summary>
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
