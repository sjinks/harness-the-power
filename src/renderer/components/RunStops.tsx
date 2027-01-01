import { type RunStop, TOKEN_BUDGET_EXPLANATION, currentRunStop } from '../../shared/run-status';
import type { SessionConnection, SessionViewState } from '../hooks/useSession';
import { Alert, Spinner } from './ui';

/** Render from the snapshot, but check again before a user action changes the session. */
export interface SessionActionGuard {
    readonly pending: boolean;
    readonly isPending: () => boolean;
}

function stopTitle(stop: RunStop, current: boolean): string {
    if (!current) {
        return `Earlier run ${stop.kind}`;
    }

    return stop.kind === 'cancelled' ? 'The run was cancelled' : 'The run stopped';
}

export function RunStopNotice({
    stop,
    current,
    connection,
    view,
    blocked,
    sessionAction,
}: {
    readonly stop: RunStop;
    readonly current: boolean;
    readonly connection: SessionConnection;
    readonly view: SessionViewState;
    readonly blocked: boolean;
    readonly sessionAction?: SessionActionGuard;
}): React.ReactNode {
    const active = current && !view.running;
    const tone = stop.kind === 'failed' ? 'error' : 'warning';

    return (
        <div key={stop.id} className="htp-run-stop" data-stop-id={stop.id}>
            <Alert tone={stop.kind === 'cancelled' ? 'info' : tone} title={stopTitle(stop, current)}>
                <p>
                    <strong>{stop.kind}</strong> ·{' '}
                    <time dateTime={stop.stoppedAt}>Recorded {new Date(stop.stoppedAt).toLocaleString()}</time>
                </p>
                <pre className="htp-pre htp-pre--scroll">{stop.reason}</pre>
                {stop.reason.includes('token') && <p>{TOKEN_BUDGET_EXPLANATION}</p>}
            </Alert>
            {active && stop.recoverable && (
                <div className="htp-run-stop__recovery">
                    <button
                        type="button"
                        className="cyber-btn cyber-btn--sm"
                        aria-label="Continue stopped session"
                        aria-busy={view.continuing === true}
                        disabled={
                            view.continuing === true ||
                            view.submitting ||
                            view.status !== 'live' ||
                            blocked ||
                            sessionAction?.pending
                        }
                        onClick={() => {
                            if (sessionAction?.isPending()) {
                                return;
                            }

                            // The connection retains failures inline for retry; do not also throw an unhandled event promise.
                            void connection.continueRun(stop.id).catch(() => undefined);
                        }}
                    >
                        Continue
                    </button>
                    {view.continuing && (
                        <span role="status">
                            <Spinner /> Starting continuation…
                        </span>
                    )}
                    {blocked && <p>Resolve the pending approval or question before continuing.</p>}
                    {view.continuationError && (
                        <p role="alert">Continuation failed: {view.continuationError} You can retry.</p>
                    )}
                </div>
            )}
            {active && !stop.recoverable && (
                <p>Continuation is unavailable for this stop. Resolve its cause and send a new message.</p>
            )}
        </div>
    );
}

export function RunStops({
    connection,
    view,
    blocked,
    sessionAction,
    showStops = true,
}: {
    readonly connection: SessionConnection;
    readonly view: SessionViewState;
    readonly blocked: boolean;
    readonly sessionAction?: SessionActionGuard;
    readonly showStops?: boolean;
}): React.ReactNode {
    const current = currentRunStop(view.runStatus);
    const stops = showStops ? (view.runStatus?.stops ?? []) : [];
    const showTransientError = Boolean(
        view.runError && !view.running && !current && view.runStatus?.current?.state !== 'complete',
    );

    return (
        <section aria-label="Run stop history" className="htp-run-stops">
            {view.runStatusError && (
                <Alert tone="error" title="Run status unavailable">
                    <p>{view.runStatusError}</p>
                    <p>Conversation history is still available. The run's completion status could not be verified.</p>
                </Alert>
            )}
            {stops.map((stop) => (
                <RunStopNotice
                    key={stop.id}
                    stop={stop}
                    current={current?.id === stop.id}
                    connection={connection}
                    view={view}
                    blocked={blocked}
                    sessionAction={sessionAction}
                />
            ))}
            {showTransientError && (
                <Alert tone="error" title="The run stopped">
                    <pre className="htp-pre htp-pre--scroll">{view.runError}</pre>
                </Alert>
            )}
        </section>
    );
}
