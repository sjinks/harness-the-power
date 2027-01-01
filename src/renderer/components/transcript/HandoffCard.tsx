import { type ReactNode, useRef, useState } from 'react';
import type { HandoffOffer } from '../../../shared/handoff';
import { errorMessage } from '../../lib/format';
import { Alert, Spinner } from '../ui';

export function HandoffCard({
    offer,
    disabled,
    onDecision,
}: {
    readonly offer: HandoffOffer;
    readonly disabled: boolean;
    readonly onDecision: (choice: number | null) => Promise<void>;
}): ReactNode {
    const submitting = useRef(false);
    const [pending, setPending] = useState(false);
    const [failure, setFailure] = useState<string>();
    const decide = async (choice: number | null): Promise<void> => {
        if (disabled || submitting.current) {
            return;
        }

        submitting.current = true;
        setPending(true);
        setFailure(undefined);

        try {
            await onDecision(choice);
        } catch (error) {
            setFailure(errorMessage(error));
        } finally {
            // The ref excludes any other decision while this request is pending.
            // eslint-disable-next-line require-atomic-updates
            submitting.current = false;
            setPending(false);
        }
    };

    return (
        <section className="cyber-card htp-interaction" aria-label="Agent handoff">
            <div className="cyber-card__header">
                <span className="cyber-card__title">Hand off conversation</span>
                {pending && (
                    <span role="status">
                        <Spinner /> Applying choice…
                    </span>
                )}
            </div>
            <div className="cyber-card__body">
                {offer.message && <p>{offer.message}</p>}
                <div className="htp-options">
                    {offer.choices.map((choice, index) => (
                        <button
                            key={`${choice.label}:${index}`}
                            type="button"
                            disabled={disabled || pending}
                            className="htp-option"
                            onClick={() => {
                                void decide(index);
                            }}
                        >
                            <strong>{choice.label}</strong>
                            <span className="htp-text-muted">
                                {choice.agentName}
                                {choice.modelId && ` · ${choice.modelId}`}
                            </span>
                            <span style={{ whiteSpace: 'pre-wrap' }}>{choice.prompt}</span>
                        </button>
                    ))}
                </div>
                {failure && (
                    <Alert tone="error" title="Could not apply handoff">
                        {failure}
                    </Alert>
                )}
            </div>
            <div className="cyber-card__footer">
                <button
                    type="button"
                    className="cyber-btn cyber-btn--sm"
                    disabled={disabled || pending}
                    onClick={() => {
                        void decide(null);
                    }}
                >
                    Keep current agent
                </button>
            </div>
        </section>
    );
}
