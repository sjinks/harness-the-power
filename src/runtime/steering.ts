import type { AgentControllerEvent, Session } from '@mastra/core/agent-controller';

const steeringInterruptions = new WeakSet<AgentControllerEvent>();

/** Identify only the old run's abort, not terminal events from its replacement. */
export function isSteeringInterruption(event: AgentControllerEvent): boolean {
    return steeringInterruptions.has(event);
}

export async function steerSession(session: Session, content: string): Promise<void> {
    const runId = session.run.getRunId();
    const unsubscribe = runId
        ? session.onBeforeAgentEnd((event, context) => {
              if (context.runId !== runId) {
                  return;
              }
              unsubscribe();
              if (event.reason === 'aborted') {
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
        throw error;
    }
}
