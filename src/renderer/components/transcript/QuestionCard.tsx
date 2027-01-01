import { useState } from 'react';
import { errorMessage } from '../../lib/format';
import { Markdown } from '../Markdown';
import type { SessionActionGuard } from '../RunStops';
import { Alert, Badge, Icon, Spinner } from '../ui';

interface QuestionOption {
    label: string;
    description?: string;
    recommended?: boolean;
}

/** Payload of a suspended `ask_user` call. */
export interface QuestionPayload {
    question: string;
    options?: QuestionOption[];
    selectionMode?: string;
}

export function QuestionCard({
    payload,
    onSubmit,
    sessionAction,
}: {
    readonly payload: QuestionPayload;
    readonly onSubmit: (answer: string | string[]) => Promise<'sent' | 'unavailable'>;
    readonly sessionAction: SessionActionGuard;
}): React.ReactNode {
    const [text, setText] = useState('');
    const [selected, setSelected] = useState<string[]>([]);
    const [submission, setSubmission] = useState<'sending' | 'sent' | 'unavailable'>();
    const [submissionError, setSubmissionError] = useState<string>();
    const locked = submission !== undefined || sessionAction.pending;
    const multiple = payload.selectionMode === 'multi_select';
    const submit = async (answer: string | string[]): Promise<void> => {
        if (locked || sessionAction.isPending() || answer.length === 0) {
            return;
        }

        setSubmissionError(undefined);
        setSubmission('sending');

        try {
            setSubmission(await onSubmit(answer));
        } catch (error) {
            setSubmissionError(errorMessage(error));
            setSubmission(undefined);
        }
    };

    return (
        <div className="cyber-card htp-interaction" role="form" aria-label="Question from the agent">
            <div className="cyber-card__header">
                <span className="cyber-card__title">
                    <Icon name="help" size={16} /> The agent needs your input
                </span>
                <span className="htp-row" role="status">
                    {submission === 'sending' && (
                        <>
                            <Spinner /> Sending answer…
                        </>
                    )}
                    {submission === 'sent' && 'Answer sent'}
                </span>
            </div>
            <div className="cyber-card__body">
                <Markdown text={payload.question} />
                {payload.options && (
                    <div className="htp-options">
                        {payload.options.map((option) => (
                            <button
                                key={option.label}
                                type="button"
                                disabled={locked}
                                className={`htp-option ${selected.includes(option.label) ? 'htp-option--selected' : ''}`}
                                onClick={() => {
                                    if (locked || sessionAction.isPending()) {
                                        return;
                                    }

                                    let next;

                                    if (multiple) {
                                        if (selected.includes(option.label)) {
                                            next = selected.filter((label) => label !== option.label);
                                        } else {
                                            next = [...selected, option.label];
                                        }
                                    } else {
                                        next = [option.label];
                                    }

                                    setSelected(next);

                                    if (!multiple) {
                                        void submit(option.label);
                                    }
                                }}
                            >
                                <span>{option.label}</span>
                                {option.recommended && <Badge tone="green">Recommended</Badge>}
                                {option.description && <span className="htp-text-muted">{option.description}</span>}
                            </button>
                        ))}
                    </div>
                )}
                {submissionError !== undefined && (
                    <Alert tone="error" title="Could not submit your answer">
                        {submissionError}
                    </Alert>
                )}
                {submission === 'unavailable' && (
                    <Alert tone="warning" title="This question is no longer waiting for an answer" />
                )}
            </div>
            <form
                className="cyber-card__footer htp-row"
                onSubmit={(event) => {
                    event.preventDefault();
                    void submit(multiple && text.trim() === '' ? selected : text.trim());
                }}
            >
                <input
                    className="cyber-input cyber-input--sm htp-grow"
                    value={text}
                    disabled={locked}
                    placeholder={multiple ? 'Or type another answer…' : 'Type an answer…'}
                    onChange={(event) => setText(event.target.value)}
                />
                <button
                    type="submit"
                    className="cyber-btn cyber-btn--sm cyber-btn--filled"
                    disabled={locked || (multiple && text.trim() === '' && selected.length === 0)}
                >
                    Answer
                </button>
            </form>
        </div>
    );
}
