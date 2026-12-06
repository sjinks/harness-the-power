import { useEffect, useId, useRef, useState } from 'react';
import type { DialogRequest } from '../state/app';

/**
 * A question for the user, answered in the window. Electron has no `window.prompt`: it throws, and `window.confirm`
 * answers no without asking. So a name or a decision is asked here, and the field has the keyboard from the start.
 */
export function Dialog({
    request,
    onAnswer,
}: {
    readonly request: DialogRequest;
    readonly onAnswer: (answer: string | boolean | undefined) => void;
}): React.ReactNode {
    const asking = request.kind === 'text';
    const multiline = asking && request.multiline;
    const choosing = request.kind === 'choice';
    const titleId = useId();
    const input = useRef<HTMLInputElement>(null);
    const textarea = useRef<HTMLTextAreaElement>(null);
    const [value, setValue] = useState(
        asking ? (request.value ?? '') : choosing ? (request.choices[0]?.value ?? '') : '',
    );
    const danger = request.kind === 'confirm' && request.danger;
    const confirmLabel = choosing ? 'Continue' : (request.confirmLabel ?? 'OK');
    const cancelLabel = choosing ? 'Cancel' : (request.cancelLabel ?? 'Cancel');
    const fieldId = useId();
    const confirmButton = useRef<HTMLButtonElement>(null);
    const select = useRef<HTMLSelectElement>(null);
    useEffect(() => {
        // Something in the dialog has the keyboard from the start: the field, with its text selected so that a new
        // name replaces it, or else the button that confirms.
        if (asking) {
            const field = multiline ? textarea.current : input.current;
            field?.focus();
            field?.select();
        } else if (choosing) {
            select.current?.focus();
        } else {
            confirmButton.current?.focus();
        }
    }, [asking, choosing, multiline]);

    return (
        <div
            className="cyber-modal cyber-modal--sm cyber-modal--open htp-dialog"
            role="presentation"
            onPointerDown={(event) => {
                if (event.target === event.currentTarget) {
                    onAnswer(undefined);
                }
            }}
        >
            <div
                className={`cyber-modal__dialog htp-dialog__box ${request.kind === 'confirm' && request.monospace ? 'htp-dialog__box--code' : ''}`}
                role={choosing ? 'dialog' : asking ? 'form' : 'alertdialog'}
                aria-modal="true"
                aria-labelledby={titleId}
                onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                        event.preventDefault();
                        event.stopPropagation();
                        onAnswer(undefined);
                    } else if (
                        asking &&
                        event.key === 'Enter' &&
                        !event.nativeEvent.isComposing &&
                        (!multiline || event.ctrlKey || event.metaKey)
                    ) {
                        event.preventDefault();
                        onAnswer(value.trim());
                    }
                }}
            >
                <header className="cyber-modal__header">
                    <h2 className="cyber-modal__title htp-dialog__title" id={titleId}>
                        {request.title}
                    </h2>
                </header>
                <div className="cyber-modal__body htp-dialog__body">
                    {request.kind === 'text' ? (
                        <>
                            <label className="htp-dialog__label" htmlFor={fieldId}>
                                {request.label}
                            </label>
                            {multiline ? (
                                <textarea
                                    ref={textarea}
                                    id={fieldId}
                                    className="cyber-input"
                                    rows={5}
                                    value={value}
                                    spellCheck={false}
                                    placeholder={request.placeholder}
                                    onChange={(event) => setValue(event.target.value)}
                                />
                            ) : (
                                <input
                                    ref={input}
                                    id={fieldId}
                                    className="cyber-input"
                                    type="text"
                                    value={value}
                                    spellCheck={false}
                                    autoComplete="off"
                                    placeholder={request.placeholder}
                                    onChange={(event) => setValue(event.target.value)}
                                />
                            )}
                        </>
                    ) : request.kind === 'choice' ? (
                        <select
                            ref={select}
                            aria-label={request.title}
                            className="cyber-select"
                            value={value}
                            onChange={(event) => setValue(event.currentTarget.value)}
                        >
                            {request.choices.map((choice) => (
                                <option key={choice.value} value={choice.value}>
                                    {choice.label}
                                </option>
                            ))}
                        </select>
                    ) : request.monospace ? (
                        <>
                            {request.description && <p className="htp-dialog__description">{request.description}</p>}
                            <pre className="htp-dialog__message htp-dialog__message--code">{request.message}</pre>
                        </>
                    ) : (
                        <p className="htp-dialog__message">{request.message}</p>
                    )}
                </div>
                <footer className="cyber-modal__footer">
                    <button type="button" className="cyber-btn cyber-btn--sm" onClick={() => onAnswer(undefined)}>
                        {cancelLabel}
                    </button>
                    <button
                        ref={confirmButton}
                        type="button"
                        className={`cyber-btn cyber-btn--sm ${danger ? 'cyber-btn--magenta' : 'cyber-btn--filled'}`}
                        disabled={(asking || choosing) && value.trim().length === 0}
                        onClick={() => onAnswer(asking || choosing ? value.trim() : true)}
                    >
                        {confirmLabel}
                    </button>
                </footer>
            </div>
        </div>
    );
}
