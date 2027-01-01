import { type AgentControllerEvent, type Session, isSessionStartupCancelledError } from '@mastra/core/agent-controller';

const steeringInterruptions = new WeakSet<AgentControllerEvent>();
const latestSteering = new WeakMap<Session, object>();

/** Identify only the old run's abort, not terminal events from its replacement. */
export function isSteeringInterruption(event: AgentControllerEvent): boolean {
    return steeringInterruptions.has(event);
}

/** Suppress only startup cancellation caused by a later steering dispatch. */
export async function guardSessionStartup(session: Session, dispatch: () => Promise<void>): Promise<void> {
    const steering = latestSteering.get(session);

    try {
        await dispatch();
    } catch (error) {
        if (isSessionStartupCancelledError(error) && latestSteering.get(session) !== steering) {
            return;
        }

        throw error;
    }
}

export async function steerSession(
    session: Session,
    dispatch: () => Promise<void>,
    onInterruptedFailure?: (error: unknown) => void,
): Promise<void> {
    const steering = { interrupted: false };
    latestSteering.set(session, steering);
    const runId = session.getCurrentRunId();
    const unsubscribe = runId
        ? session.onBeforeAgentEnd((event, context) => {
              if (context.runId !== runId) {
                  return;
              }

              unsubscribe();

              if (event.reason === 'aborted' && event.abortReason !== 'thread-lease-lost') {
                  steering.interrupted = true;
                  steeringInterruptions.add(event);
              }
          })
        : () => undefined;

    try {
        await dispatch();
        // An active-session send can resolve on admission, before the old run ends.
        // Its terminal hook, rather than this promise, owns successful cleanup.
    } catch (error) {
        unsubscribe();

        // A later steer aborts pending SDK startup too. Only that superseded
        // dispatch is nonterminal; explicit cancellation and real failures still surface.
        if (isSessionStartupCancelledError(error) && latestSteering.get(session) !== steering) {
            return;
        }

        if (steering.interrupted) {
            onInterruptedFailure?.(error);
        }

        throw error;
    }
}
