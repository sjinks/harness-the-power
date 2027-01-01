import type { Toast } from '../state/app';
import { Icon } from './ui';

function toastClass(kind: Toast['kind']): string {
    const modifier = kind === 'info' ? '' : `cyber-toast--${kind}`;

    return `cyber-toast ${modifier}`;
}

function toastIcon(kind: Toast['kind']): 'error' | 'warning' | 'success' | 'info' {
    if (kind === 'error' || kind === 'warning' || kind === 'success') {
        return kind;
    }

    return 'info';
}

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
                    className={toastClass(toast.kind)}
                    role={toast.kind === 'error' ? 'alert' : 'status'}
                >
                    <div className="cyber-toast__title">
                        <Icon name={toastIcon(toast.kind)} size={15} />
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
