import { type AgentControllerEvent, type Session, isSessionStartupCancelledError } from '@mastra/core/agent-controller';

const steeringInterruptions = new WeakSet<AgentControllerEvent>();
const latestSteering = new WeakMap<Session, object>();

/** Identify only the old run's abort, not terminal events from its replacement. */
export function isSteeringInterruption(event: AgentControllerEvent): boolean {
    return steeringInterruptions.has(event);
}

export async function steerSession(session: Session, content: string): Promise<void> {
    const dispatch = {};
    latestSteering.set(session, dispatch);
    const runId = session.run.getRunId();
    const unsubscribe = runId
        ? session.onBeforeAgentEnd((event, context) => {
              if (context.runId !== runId) {
                  return;
              }
              unsubscribe();
              if (event.reason === 'aborted' && event.abortReason !== 'thread-lease-lost') {
                  steeringInterruptions.add(event);
              }
          })
        : () => undefined;

    try {
        await session.steer({ content });
        // An active-session send can resolve on admission, before the old run ends.
        // Its terminal hook, rather than this promise, owns successful cleanup.
    } catch (error) {
        unsubscribe();
        // A later steer aborts pending SDK startup too. Only that superseded
        // dispatch is nonterminal; explicit cancellation and real failures still surface.
        if (isSessionStartupCancelledError(error) && latestSteering.get(session) !== dispatch) {
            return;
        }
        throw error;
    }
}
