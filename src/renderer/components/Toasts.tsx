import type { Toast } from '../state/app';
import { Icon } from './ui';

/** Notifications pinned to the bottom corner; errors stay longer because they need reading. */
export function Toasts({
    toasts,
    onDismiss,
}: {
    readonly toasts: Toast[];
    readonly onDismiss: (id: number) => void;
}): React.ReactNode {
    return (
        <div className="cyber-toast-region htp-toasts" role="region" aria-label="Notifications">
            {toasts.map((toast) => (
                <div
                    key={toast.id}
                    className={`cyber-toast ${toast.kind === 'info' ? '' : `cyber-toast--${toast.kind}`}`}
                    role={toast.kind === 'error' ? 'alert' : 'status'}
                >
                    <div className="cyber-toast__title">
                        <Icon
                            name={
                                toast.kind === 'error'
                                    ? 'error'
                                    : toast.kind === 'warning'
                                      ? 'warning'
                                      : toast.kind === 'success'
                                        ? 'success'
                                        : 'info'
                            }
                            size={15}
                        />
                        {toast.message}
                    </div>
                    {toast.detail && <div className="cyber-toast__message">{toast.detail}</div>}
                    <button
                        type="button"
                        className="cyber-toast__close"
                        aria-label="Dismiss"
                        onClick={() => onDismiss(toast.id)}
                    />
                </div>
            ))}
        </div>
    );
}
