import { useEffect, useState } from 'react';
import type { AppController } from '../state/controller';
import { errorMessage } from '../lib/format';

export function ModelCapabilitiesSettings({
    app,
    active,
}: {
    readonly app: AppController;
    readonly active: boolean;
}): React.ReactNode {
    const [original, setOriginal] = useState<string>();
    const [text, setText] = useState('');
    const [pending, setPending] = useState(false);
    const [error, setError] = useState<string>();
    const [saved, setSaved] = useState(false);

    useEffect(() => {
        if (!active || original !== undefined) {
            return undefined;
        }

        let abandoned = false;
        const readFile = async () => app.api.modelCapabilities();
        void readFile().then(
            (file) => {
                if (!abandoned) {
                    setOriginal(file.text);
                    setText(file.text);
                    setError(file.error);
                }
            },
            (reason: unknown) => {
                if (!abandoned) {
                    setError(errorMessage(reason));
                }
            },
        );

        return () => {
            abandoned = true;
        };
    }, [active, app, original]);

    const update = async (save: boolean): Promise<void> => {
        setPending(true);
        setSaved(false);

        try {
            const file =
                save && original !== undefined
                    ? await app.api.saveModelCapabilities(text, original)
                    : await app.api.modelCapabilities();

            setOriginal(file.text);
            setText(file.text);
            setError(file.error);
            setSaved(save);
        } catch (reason) {
            setError(errorMessage(reason));
        } finally {
            setPending(false);
        }
    };

    return (
        <>
            <p>
                Add overrides under <code>models</code>, keyed by exact <code>provider/model</code> IDs. Use{' '}
                <code>contextWindowTokens</code> and <code>maxOutputTokens</code> to budget retained context. Use{' '}
                <code>reasoningEfforts</code> to set picker options for providers with reasoning controls. Use{' '}
                <code>inputModalities</code> to allow text or text and images. Omitted fields use model defaults.
            </p>
            <textarea
                className="cyber-textarea"
                aria-label="models.json"
                rows={12}
                spellCheck={false}
                value={text}
                disabled={pending || original === undefined}
                onChange={(event) => {
                    setText(event.currentTarget.value);
                    setSaved(false);
                }}
            />
            {error && <p role="alert">{error}</p>}
            {saved && <p role="status">Saved models.json</p>}
            <div className="htp-row htp-row--wrap">
                <button
                    type="button"
                    className="cyber-btn cyber-btn--sm"
                    disabled={pending || original === undefined || original === text}
                    onClick={() => {
                        void update(true);
                    }}
                >
                    Save models.json
                </button>
                <button
                    type="button"
                    className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                    disabled={pending || (original === undefined && !error)}
                    onClick={() => {
                        void update(false);
                    }}
                >
                    {original !== undefined && original !== text ? 'Discard edits and reload' : 'Reload from disk'}
                </button>
            </div>
        </>
    );
}
