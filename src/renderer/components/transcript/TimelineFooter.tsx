import type { DisplayState, SessionViewState } from '../../hooks/useSession';
import { truncate } from '../../lib/format';
import { Icon } from '../ui';
import { Collapsible } from './Collapsible';

export function TaskList({ tasks }: { readonly tasks: DisplayState['tasks'] }): React.ReactNode {
    if (tasks.length === 0) {
        return null;
    }

    return (
        <Collapsible
            className="htp-tasks"
            defaultOpen
            summary={
                <>
                    <Icon name="check" size={13} /> Tasks{' '}
                    <span className="htp-text-muted">
                        {tasks.filter((task) => task.status === 'completed').length}/{tasks.length}
                    </span>
                </>
            }
        >
            <ul className="htp-tasks__list">
                {tasks.map((task) => (
                    <li key={task.id} className={task.status === 'completed' ? 'htp-text-muted htp-strike' : undefined}>
                        <Icon name={task.status === 'completed' ? 'check' : 'clock'} size={13} />
                        {task.content}
                    </li>
                ))}
            </ul>
        </Collapsible>
    );
}

export function FollowUps({
    items,
    onAction,
    disabled,
}: {
    readonly items: SessionViewState['queuedMessages'];
    readonly onAction: (id: string, action: 'cancel' | 'steer') => void;
    readonly disabled: boolean;
}): React.ReactNode {
    if (items.length === 0) {
        return null;
    }

    return (
        <div className="htp-queued">
            <Icon name="clock" size={14} />
            {items.some(({ retry }) => retry) ? 'Follow-up messages' : 'Queued for after this turn:'}
            {items.map(({ id, text, pending, retry }) => (
                <span key={id} className="htp-queued__item">
                    <span title={text}>{truncate(text, 80)}</span>
                    {retry && (
                        <span className="htp-text-muted">
                            Steering failed. This message will not send automatically. Choose Steer to retry or Cancel
                            to remove it.
                        </span>
                    )}
                    <button
                        type="button"
                        className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                        aria-label={`Steer with queued message: ${truncate(text, 80)}`}
                        disabled={disabled || pending}
                        onClick={() => onAction(id, 'steer')}
                    >
                        Steer
                    </button>
                    <button
                        type="button"
                        className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                        aria-label={`Cancel queued message: ${truncate(text, 80)}`}
                        disabled={disabled || pending}
                        onClick={() => onAction(id, 'cancel')}
                    >
                        Cancel
                    </button>
                </span>
            ))}
        </div>
    );
}
