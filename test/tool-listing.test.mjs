import assert from 'node:assert/strict';
import test from 'node:test';
import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { createTool } from '@mastra/core/tools';
import { listTools } from '../dist/runtime/tool-listing.js';

test('lists assigned tools independently of provider model resolution', async () => {
    const agent = new Agent({
        id: 'inventory-agent',
        name: 'Inventory agent',
        instructions: 'Inventory fixture',
        model: () => {
            throw new Error('No provider model available');
        },
        tools: {
            inventory_fixture: createTool({
                id: 'inventory_fixture',
                description: 'Read the inventory fixture',
                execute: () => 'fixture',
            }),
        },
    });
    const controller = new AgentController({
        includeDefaultGateways: false,
        id: 'inventory-controller',
        agent,
        defaultModeId: 'inventory',
        modes: [{ id: 'inventory', name: 'Inventory' }],
    });

    for (const modelId of [undefined, 'unavailable/model']) {
        const listing = await listTools(controller, { modelId, categoryOf: () => null });
        assert.equal(listing.ok, true);
        const mode = listing.modes.find((item) => item.isDefault);
        assert.equal(mode?.modeId, 'inventory');
        assert.ok(mode.tools.some(({ name }) => name === 'inventory_fixture'));
    }
});
