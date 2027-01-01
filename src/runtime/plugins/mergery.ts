import { createMergeryReplyHandler } from '../integrations/mergery/http.js';
import { MergerySessionState } from '../integrations/mergery/session-state.js';
import type { BuiltinConnector } from './connectors.js';

interface MergeryConnector extends BuiltinConnector {
    readonly reply: ReturnType<typeof createMergeryReplyHandler>;
}

type MergeryConnectorOptions = Omit<Parameters<typeof createMergeryReplyHandler>[0], 'state'>;

/** One runtime's Mergery connector. HTTP mounting and runtime readiness stay with the host. */
export function createMergeryConnector(options: MergeryConnectorOptions): MergeryConnector {
    const state = new MergerySessionState();

    return {
        id: 'htp.mergery',
        channelSessionHooks: {
            promptForSession: (sessionId) => state.promptForSession(sessionId),
            backgroundProcessExited: (event) => state.backgroundProcessExited(event),
        },
        reply: createMergeryReplyHandler({ ...options, state }),
    };
}
