import { A2aListener } from '../integrations/a2a/listener.js';
import { createA2aRoutes } from '../integrations/a2a/routes.js';
import type { ManagedBuiltinConnector } from './connectors.js';

type A2aConnectorOptions = Omit<Parameters<typeof A2aListener.createRecoverable>[0], 'workspaces'>;

/** A2A owns its recoverable listener and durable task ledger, even when protocol ingress is disabled. */
export function createA2aConnector(options: A2aConnectorOptions): ManagedBuiltinConnector<A2aListener> {
    let listener: A2aListener | undefined;

    return {
        id: 'htp.a2a',
        channelSessionHooks: {},
        administrationRoutes: createA2aRoutes,
        async start(workspaces) {
            listener = await A2aListener.createRecoverable({ ...options, workspaces });

            return listener;
        },
        async close() {
            await listener?.close();
        },
    };
}
