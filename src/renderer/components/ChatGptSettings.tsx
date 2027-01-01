import { useEffect, useRef, useState } from 'react';
import { CHATGPT_USAGE_URL, type ChatGptAction, type ChatGptStatus } from '../../shared/chatgpt';
import type { AppController } from '../state/controller';
import { Alert } from './ui';

export function ChatGptSettings({ app }: { readonly app: AppController }): React.ReactNode {
    const bridge = window.htp;
    const [status, setStatus] = useState<ChatGptStatus>();
    const [busy, setBusy] = useState<ChatGptAction>();
    const [error, setError] = useState('');
    const cancellation = useRef({ requested: false });

    useEffect(() => {
        if (!bridge) {
            return undefined;
        }

        let mounted = true;
        const refresh = (): void => {
            void bridge.chatGpt('status').then(
                (next) => {
                    if (mounted) {
                        setStatus(next);
                    }
                },
                (failure: unknown) => {
                    if (mounted) {
                        setError(String(failure));
                    }
                },
            );
        };

        refresh();
        const unsubscribe = bridge.onChatGptChanged(refresh);

        return () => {
            mounted = false;
            unsubscribe();
        };
    }, [bridge]);

    if (!bridge) {
        return 'Open the desktop app to connect a ChatGPT account.';
    }

    const run = async (action: ChatGptAction, id?: string): Promise<void> => {
        setBusy(action);
        setError('');
        cancellation.current = { requested: false };

        try {
            const next = await bridge.chatGpt(action, id);
            setStatus(next);

            if (action === 'sign-in' && next.notice === 'plan-enabled') {
                void app.confirm({
                    title: 'You’re using your ChatGPT plan',
                    message:
                        'Eligible requests with ChatGPT models use your ChatGPT plan. You can review usage in ChatGPT Settings.',
                    confirmLabel: 'Got it',
                    cancelLabel: 'Close',
                });
            }
        } catch (failure) {
            if (!cancellation.current.requested) {
                setError(String(failure));
            }
        } finally {
            setBusy(undefined);
            void bridge.chatGpt('status').then(setStatus, () => undefined);
        }
    };
    const active = status?.accounts.find((account) => account.id === status.activeId);
    const signingIn = busy === 'sign-in' || status?.signingIn;
    const chooseAccount = status && status.accounts.length > 1;

    return (
        <div className="htp-chatgpt-settings">
            {chooseAccount ? (
                <select
                    className="cyber-select cyber-select--sm"
                    aria-label="Active ChatGPT account"
                    disabled={busy !== undefined || Boolean(signingIn)}
                    value={status.activeId}
                    onChange={(event) => {
                        void run('select', event.target.value);
                    }}
                >
                    {status.accounts.map((account) => (
                        <option key={account.id} value={account.id}>
                            {account.label}
                        </option>
                    ))}
                </select>
            ) : (
                active && <span>{active.label}</span>
            )}
            {signingIn ? (
                <div className="htp-row">
                    <span>Finish signing in in your browser.</span>
                    <button
                        type="button"
                        className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                        onClick={() => {
                            cancellation.current.requested = true;
                            void bridge
                                .chatGpt('cancel')
                                .then(setStatus, (failure: unknown) => setError(String(failure)));
                        }}
                    >
                        Cancel
                    </button>
                </div>
            ) : (
                <div className="htp-row">
                    {(!active?.signedIn || !active.planEnabled) && (
                        <button
                            type="button"
                            className="cyber-btn cyber-btn--sm"
                            data-oai-siwc-button
                            disabled={Boolean(busy)}
                            onClick={() => {
                                void run('sign-in', active?.id);
                            }}
                        >
                            {active?.signedIn ? 'Enable ChatGPT plan usage' : 'Continue with ChatGPT'}
                        </button>
                    )}
                    {active && (
                        <button
                            type="button"
                            className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                            disabled={Boolean(busy)}
                            onClick={() => {
                                void run('sign-in');
                            }}
                        >
                            Add account
                        </button>
                    )}
                    {active?.signedIn && (
                        <button
                            type="button"
                            className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                            disabled={Boolean(busy)}
                            onClick={() => {
                                void run('sign-out');
                            }}
                        >
                            Sign out
                        </button>
                    )}
                </div>
            )}
            {active?.signedIn &&
                (active.planEnabled ? (
                    <a className="htp-link" href={CHATGPT_USAGE_URL} target="_blank" rel="noreferrer">
                        Manage ChatGPT usage
                    </a>
                ) : (
                    <span>ChatGPT plan usage is disabled for this account.</span>
                ))}
            {status?.notice === 'revocation-unconfirmed' && (
                <Alert tone="warning">
                    Signed out on this device. Remote revocation could not be confirmed. You can disconnect the app in
                    ChatGPT Settings.
                </Alert>
            )}
            {status?.notice === 'reauthorize' && (
                <Alert tone="warning">Sign in again to renew access to your ChatGPT plan.</Alert>
            )}
            {error && <Alert tone="error">{error}</Alert>}
        </div>
    );
}
