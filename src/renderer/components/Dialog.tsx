import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { DialogRequest } from '../state/app';
import type { AppController } from '../state/controller';
import { useStore } from '../state/store';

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
    const bodyId = useId();
    const dialog = useRef<HTMLDialogElement>(null);
    const input = useRef<HTMLInputElement>(null);
    const textarea = useRef<HTMLTextAreaElement>(null);
    let initialValue = '';

    if (asking) {
        initialValue = request.value ?? '';
    } else if (choosing) {
        initialValue = request.choices[0]?.value ?? '';
    }

    const [value, setValue] = useState(initialValue);
    const danger = request.kind === 'confirm' && request.danger;
    const confirmLabel = choosing ? 'Continue' : (request.confirmLabel ?? 'OK');
    const cancelLabel = choosing ? 'Cancel' : (request.cancelLabel ?? 'Cancel');
    const fieldId = useId();
    const confirmButton = useRef<HTMLButtonElement>(null);
    const cancelButton = useRef<HTMLButtonElement>(null);
    const select = useRef<HTMLSelectElement>(null);
    useLayoutEffect(() => {
        const element = dialog.current;
        element?.showModal();

        // Something in the dialog has the keyboard from the start: the field, with its text selected so that a new
        // name replaces it, or else the safe action for an irreversible decision.
        if (asking) {
            const field = multiline ? textarea.current : input.current;
            field?.focus();
            field?.select();
        } else if (choosing) {
            select.current?.focus();
        } else {
            (danger ? cancelButton.current : confirmButton.current)?.focus();
        }

        return () => element?.close();
    }, [asking, choosing, multiline, danger]);

    const role = request.kind === 'confirm' ? 'alertdialog' : 'dialog';
    const empty = (asking || choosing) && value.trim().length === 0;

    function answer(result: string | boolean | undefined): void {
        // Closing first releases native modality and restores the opener before a queued question or
        // the calling action tries to move focus. The open check also prevents duplicate answers.
        if (dialog.current?.open) {
            dialog.current.close();
            onAnswer(result);
        }
    }

    function body(): React.ReactNode {
        if (request.kind === 'text') {
            return (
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
            );
        }

        if (request.kind === 'choice') {
            return (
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
            );
        }

        if (request.monospace) {
            return (
                <>
                    {request.description && <p className="htp-dialog__description">{request.description}</p>}
                    <pre className="htp-dialog__message htp-dialog__message--code">{request.message}</pre>
                </>
            );
        }

        return <p className="htp-dialog__message">{request.message}</p>;
    }

    return (
        <dialog
            ref={dialog}
            className={`cyber-dialog cyber-dialog--sm htp-dialog htp-dialog__box ${request.kind === 'confirm' && request.monospace ? 'htp-dialog__box--code' : ''}`}
            role={role}
            aria-modal="true"
            aria-labelledby={titleId}
            aria-describedby={request.kind === 'confirm' ? bodyId : undefined}
            onCancel={(event) => {
                event.preventDefault();
                answer(undefined);
            }}
            onPointerDown={(event) => {
                if (event.target === event.currentTarget) {
                    const bounds = event.currentTarget.getBoundingClientRect();

                    if (
                        event.clientX < bounds.left ||
                        event.clientX > bounds.right ||
                        event.clientY < bounds.top ||
                        event.clientY > bounds.bottom
                    ) {
                        answer(undefined);
                    }
                }
            }}
            onKeyDown={(event) => {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    answer(undefined);
                } else if (
                    asking &&
                    (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) &&
                    event.key === 'Enter' &&
                    !event.nativeEvent.isComposing &&
                    (!multiline || event.ctrlKey || event.metaKey)
                ) {
                    event.preventDefault();

                    if (!empty) {
                        answer(value.trim());
                    }
                }
            }}
        >
            <header className="cyber-modal__header">
                <h2 className="cyber-modal__title htp-dialog__title" id={titleId}>
                    {request.title}
                </h2>
            </header>
            <div className="cyber-modal__body htp-dialog__body" id={bodyId}>
                {body()}
            </div>
            <footer className="cyber-modal__footer">
                <button
                    ref={cancelButton}
                    type="button"
                    className="cyber-btn cyber-btn--sm"
                    onClick={() => answer(undefined)}
                >
                    {cancelLabel}
                </button>
                <button
                    ref={confirmButton}
                    type="button"
                    className={`cyber-btn cyber-btn--sm ${danger ? 'cyber-btn--magenta' : 'cyber-btn--filled'}`}
                    disabled={empty}
                    onClick={() => answer(asking || choosing ? value.trim() : true)}
                >
                    {confirmLabel}
                </button>
            </footer>
        </dialog>
    );
}

/** Keep the active question mounted when another request joins the queue. */
export function DialogHost({ app }: { readonly app: AppController }): React.ReactNode {
    const request = useStore(app.store).dialogs.at(0);

    return request ? (
        <Dialog key={request.id} request={request} onAnswer={(answer) => app.answerDialog(answer)} />
    ) : null;
}
