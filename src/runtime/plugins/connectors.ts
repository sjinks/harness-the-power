import type { ChannelSessionHooks } from '../channel-session-hooks.js';
import { type BuiltinPluginId, addBuiltinPluginId } from './registry.js';

export interface BuiltinConnector {
    readonly id: BuiltinPluginId;
    readonly channelSessionHooks: ChannelSessionHooks;
}

/** Collect only the channel hooks the host already supports, without granting connectors new capabilities. */
export function collectConnectorSessionHooks(connectors: readonly BuiltinConnector[]): ChannelSessionHooks {
    const ids = new Set<BuiltinPluginId>();
    const registered = [...connectors];

    for (const connector of registered) {
        addBuiltinPluginId(ids, connector.id);
    }

    const hooks: ChannelSessionHooks = {};

    if (registered.some(({ channelSessionHooks }) => channelSessionHooks.promptForSession)) {
        hooks.promptForSession = (sessionId) => {
            let selected: { owner: BuiltinPluginId; prompt: string } | undefined;

            for (const { id, channelSessionHooks } of registered) {
                const prompt = channelSessionHooks.promptForSession?.(sessionId);

                if (!prompt) {
                    continue;
                }

                if (selected) {
                    throw new Error(`Competing channel prompts for the same session: ${selected.owner} and ${id}`);
                }

                selected = { owner: id, prompt };
            }

            return selected?.prompt;
        };
    }

    if (registered.some(({ channelSessionHooks }) => channelSessionHooks.backgroundProcessExited)) {
        hooks.backgroundProcessExited = (event) => {
            const failures: unknown[] = [];

            for (const { channelSessionHooks } of registered) {
                try {
                    channelSessionHooks.backgroundProcessExited?.(event);
                } catch (error) {
                    failures.push(error);
                }
            }

            if (failures.length === 1) {
                throw failures[0];
            }

            if (failures.length > 1) {
                throw new AggregateError(failures, 'Connector process-exit observers failed.');
            }
        };
    }

    return hooks;
}
