import { useEffect, useRef, useState } from 'react';
import type { ProviderKeyStatus } from '../../shared/bridge';
import type { ModelInfo } from '../../shared/protocol';
import type { ClassifierModelInfo } from '../api/client';
import { Alert } from './ui';

export function ProviderKeySettings({
    models,
    classifierModels,
    active,
}: {
    readonly models: ModelInfo[];
    readonly classifierModels: ClassifierModelInfo[];
    readonly active: boolean;
}): React.ReactNode {
    const bridge = window.htp;
    const [status, setStatus] = useState<ProviderKeyStatus>();
    const [provider, setProvider] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const input = useRef<HTMLInputElement>(null);

    useEffect(() => {
        if (bridge && active) {
            void bridge
                .providerKeys({ type: 'status' })
                .then(setStatus, (failure: unknown) => setError(String(failure)));
        }
    }, [active, bridge]);

    if (!bridge) {
        return 'Open the desktop app to save API keys securely.';
    }

    if (status?.available === false) {
        return 'Unlock or enable your system keyring to save API keys here.';
    }

    const providers = new Map<string, string>(status?.savedProviders.map((id) => [id, id]));

    for (const [id, name] of [
        ['typesafe-ai', 'TypeSafe AI'],
        ['anthropic', 'Anthropic'],
        ['google', 'Google'],
        ['openai', 'OpenAI'],
    ]) {
        providers.set(id, name);
    }

    for (const model of models) {
        if (model.apiKeyProviderName) {
            providers.set(model.provider, model.apiKeyProviderName);
        }
    }

    const saved = status?.savedProviders.includes(provider);
    const model = models.find((entry) => entry.provider === provider);
    const configured =
        models.some((entry) => entry.provider === provider && entry.hasApiKey) ||
        classifierModels.some((entry) => entry.id.startsWith(`${provider}/`) && entry.configured);
    let statusLabel = 'No API key';

    if (saved) {
        statusLabel = 'Saved securely';
    } else if (configured) {
        statusLabel = 'Using global environment or app .env';
    }

    const providerName = providers.get(provider);
    const update = async (key: string | null): Promise<void> => {
        setBusy(true);
        setError('');

        try {
            setStatus(await bridge.providerKeys({ type: 'update', provider, key }));

            if (input.current) {
                input.current.value = '';
            }

            if (key === null && !model) {
                setProvider('');
            }
        } catch (failure) {
            setError(String(failure));
        } finally {
            setBusy(false);
        }
    };

    return (
        <form
            className="htp-provider-keys"
            onSubmit={(event) => {
                event.preventDefault();

                if (input.current) {
                    void update(input.current.value);
                }
            }}
        >
            <div className="htp-row">
                <select
                    aria-label="API key provider"
                    className="cyber-select cyber-select--sm"
                    value={provider}
                    disabled={!status?.available || busy}
                    onChange={(event) => {
                        setProvider(event.target.value);
                        setError('');

                        if (input.current) {
                            input.current.value = '';
                        }
                    }}
                >
                    <option value="">Choose a provider</option>
                    {[...providers]
                        .sort(([, left], [, right]) => left.localeCompare(right))
                        .map(([id, name]) => (
                            <option key={id} value={id}>
                                {name}
                                {status?.savedProviders.includes(id) ? ' (key saved)' : ''}
                            </option>
                        ))}
                </select>
                {provider && (
                    <span role="status" className="htp-text-muted">
                        {statusLabel}
                    </span>
                )}
            </div>
            {provider && (
                <div className="htp-row">
                    {(model?.apiKeyProviderName ?? providerName) && (
                        <>
                            <input
                                ref={input}
                                type="password"
                                aria-label="Provider API key"
                                className="cyber-input cyber-input--sm"
                                placeholder={saved ? 'Enter a replacement key' : 'Enter an API key'}
                                autoComplete="off"
                                spellCheck={false}
                                required
                                disabled={busy}
                            />
                            <button type="submit" className="cyber-btn cyber-btn--sm" disabled={busy}>
                                Save key
                            </button>
                        </>
                    )}
                    {saved && (
                        <button
                            type="button"
                            className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                            disabled={busy}
                            onClick={() => {
                                void update(null);
                            }}
                        >
                            Remove saved key
                        </button>
                    )}
                </div>
            )}
            {error && <Alert tone="error">{error}</Alert>}
        </form>
    );
}
