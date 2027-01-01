import type { MastraModelGatewayInterface } from '@mastra/core/llm';

export type BuiltinPluginId = `${string}.${string}`;

/** A trusted, explicitly composed module. This is an internal contract, not a public plugin ABI. */
export interface BuiltinPlugin {
    readonly id: BuiltinPluginId;
    readonly modelGateways: readonly MastraModelGatewayInterface[];
}

const pluginIdPattern = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/u;
const gatewayIdPattern = /^[a-z][a-z0-9._-]*$/u;

/** Collect identity once per contribution list, using the same rules for every capability. */
export function addBuiltinPluginId(ids: Set<BuiltinPluginId>, id: BuiltinPluginId): void {
    if (!pluginIdPattern.test(id)) {
        throw new Error(`Invalid built-in plugin ID: ${JSON.stringify(id)}`);
    }

    if (ids.has(id)) {
        throw new Error(`Duplicate built-in plugin ID: ${id}`);
    }

    ids.add(id);
}

/**
 * Validate selected built-in contributions before Mastra can discover models.
 * Keep gateway identity and order: public SDK IDs must not be renamed or overwritten.
 */
export function collectModelGateways(plugins: readonly BuiltinPlugin[]): MastraModelGatewayInterface[] {
    const pluginIds = new Set<BuiltinPluginId>();
    const gatewayOwners = new Map<string, string>();
    const gateways: MastraModelGatewayInterface[] = [];

    for (const plugin of plugins) {
        addBuiltinPluginId(pluginIds, plugin.id);

        for (const gateway of plugin.modelGateways) {
            if (!gatewayIdPattern.test(gateway.id)) {
                throw new Error(`Invalid model gateway ID in plugin ${plugin.id}: ${JSON.stringify(gateway.id)}`);
            }

            // Mastra still uses the legacy getter for discovery and routing. It must agree with the public ID.
            // eslint-disable-next-line @typescript-eslint/no-deprecated -- Match the pinned SDK's identity contract.
            const effectiveId = gateway.getId?.() ?? gateway.id;

            if (!gatewayIdPattern.test(effectiveId)) {
                throw new Error(
                    `Invalid effective model gateway ID in plugin ${plugin.id}: ${JSON.stringify(effectiveId)}`,
                );
            }

            if (effectiveId !== gateway.id) {
                throw new Error(
                    `Conflicting model gateway IDs in plugin ${plugin.id}: declared "${gateway.id}", effective "${effectiveId}"`,
                );
            }

            const contributionId = `${plugin.id}/model-gateway/${gateway.id}`;
            const owner = gatewayOwners.get(gateway.id);

            if (owner !== undefined) {
                throw new Error(`Duplicate model gateway ID "${gateway.id}": ${owner} and ${contributionId}`);
            }

            gatewayOwners.set(gateway.id, contributionId);
            gateways.push(gateway);
        }
    }

    return gateways;
}
