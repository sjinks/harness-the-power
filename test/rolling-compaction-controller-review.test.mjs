import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ReadableStream } from 'node:stream/web';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { Mastra } from '@mastra/core/mastra';
import { createTool } from '@mastra/core/tools';
import { LibSQLStore } from '@mastra/libsql';
import { z } from 'zod';
import { buildController } from '../dist/runtime/controller.js';
import { HookRuntime, HookSessions } from '../dist/runtime/hook-events.js';
import { RollingMemory } from '../dist/runtime/rolling-compaction.js';
import { DEFAULT_EXECUTION_SETTINGS } from '../dist/shared/execution-limits.js';

for (const strategy of ['pi', 'codex']) {
    test(
        `${strategy} controller seals every tool step and reuses its mid-loop checkpoint on a later turn`,
        { timeout: 30000 },
        async (t) => {
            const storage = new LibSQLStore({ id: randomUUID(), url: 'file::memory:' });
            const workerPrompts = [];
            let summaries = 0;
            const gateway = {
                id: 'fixture',
                name: 'Controller rolling fixture',
                handlesModel: (id) => id.startsWith('fixture/'),
                getApiKey: async () => 'fixture',
                fetchProviders: async () => ({}),
                buildUrl: () => undefined,
                resolveLanguageModel: ({ modelId }) => ({
                    specificationVersion: 'v2',
                    provider: 'fixture',
                    modelId,
                    supportedUrls: {},
                    async doGenerate() {
                        throw new Error('Expected streaming');
                    },
                    async doStream(options) {
                        const summary = modelId === 'summary';
                        if (summary) summaries++;
                        else workerPrompts.push(JSON.stringify(options.prompt));
                        const index = workerPrompts.length;
                        const tool = !summary && index <= 2;
                        let text;

                        if (summary) {
                            text = 'CONTROLLER_CHECKPOINT: inspected earlier items.';
                        } else if (index === 3) {
                            text = 'Finished both inspections.';
                        } else {
                            text = 'Later turn completed.';
                        }

                        return {
                            stream: new ReadableStream({
                                start(controller) {
                                    controller.enqueue({ type: 'stream-start', warnings: [] });

                                    if (tool) {
                                        controller.enqueue({
                                            type: 'tool-call',
                                            toolCallId: `inspection-${index}`,
                                            toolName: 'inspect',
                                            input: JSON.stringify({ index }),
                                        });
                                    } else {
                                        controller.enqueue({ type: 'text-start', id: 'text' });
                                        controller.enqueue({ type: 'text-delta', id: 'text', delta: text });
                                        controller.enqueue({ type: 'text-end', id: 'text' });
                                    }

                                    controller.enqueue({
                                        type: 'finish',
                                        finishReason: tool ? 'tool-calls' : 'stop',
                                        usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
                                    });
                                    controller.close();
                                },
                            }),
                        };
                    },
                }),
            };
            const config = {
                strategy,
                modelId: 'fixture/worker',
                summaryModelId: 'fixture/summary',
                budget: 4000,
                threshold: 150,
                keepRecentTokens: 1,
            };
            let memory = new RollingMemory(storage, [gateway], config);
            const hooks = new HookRuntime({
                set: { always: [], workspace: [] },
                agentHooks: new Map(),
                agents: new Map(),
                root: tmpdir(),
                trusted: true,
                sessions: new HookSessions(),
            });
            const built = buildController({
                controllerId: randomUUID(),
                workspaceName: 'Rolling controller fixture',
                storage,
                gitCoAuthor: () => '',
                systemPrompt: () => 'Inspect the requested items and answer concisely.',
                executionSettings: () => ({
                    ...DEFAULT_EXECUTION_SETTINGS,
                    executionMaxSteps: 10,
                    executionMaxTokens: 100000,
                    executionStagnantSteps: 100,
                }),
                externalFolders: () => [],
                customizations: {
                    agents: [],
                    skills: [],
                    instructions: { always: [], nested: [], matching: [], manual: [], files: [] },
                },
                mcpTools: {},
                extraTools: {
                    inspect: createTool({
                        id: 'inspect',
                        description: 'Inspect an item.',
                        inputSchema: z.object({ index: z.number() }),
                        execute: async ({ index }) => `INSPECTION_RESULT_${index} ${'detail '.repeat(700)}`,
                    }),
                },
                memory: { forModel: () => memory },
                agentMemory: { tools: () => ({}) },
                appVersion: 'fixture',
                defaultPermissions: { tools: { inspect: 'allow' }, categories: {} },
                gateways: [gateway],
                includeDefaultGateways: false,
                modelUseCount: { counts: {}, track() {} },
                hooks,
                lspSearchPaths: [],
                resolveAgentModel: () => undefined,
                codeMode: () => false,
                log: { warn() {} },
            });
            const mastra = new Mastra({
                storage,
                gateways: [gateway],
                agents: { worker: built.agent },
                agentControllers: { controller: built.controller },
            });

            t.after(async () => {
                await built.controller.destroy();
                await mastra.shutdown();
            });
            built.setDefaultModel('fixture/worker');
            await built.controller.init();
            const id = randomUUID();
            const session = await built.controller.createSession({ id, threadId: id });
            await session.sendMessage({
                content: 'ACTIVE_CONTROLLER_GOAL: inspect item one and item two.',
                untilIdle: true,
            });
            assert.equal(workerPrompts.length, 3);
            assert.ok(summaries > 0, 'a checkpoint is created during the real controller tool loop');
            assert.match(workerPrompts[2], /CONTROLLER_CHECKPOINT/);
            assert.match(workerPrompts[2], /INSPECTION_RESULT_2/);
            assert.doesNotMatch(workerPrompts[2], /INSPECTION_RESULT_1/);
            const threadId = session.thread.getId();
            const thread = await memory.getThreadById({ threadId });
            const checkpoint = thread.metadata.htpCompactionCheckpoints[strategy];
            const store = await storage.getStore('memory');
            const firstRows = (await store.listMessages({ threadId, resourceId: thread.resourceId, perPage: false }))
                .messages;

            for (const index of [1, 2]) {
                const rows = firstRows.filter((message) =>
                    JSON.stringify(message).includes(`INSPECTION_RESULT_${index}`),
                );

                assert.equal(rows.length, 1, `tool result ${index} is stored in exactly one response row`);
            }

            assert.equal(new Set(firstRows.map((message) => message.id)).size, firstRows.length);
            assert.equal(
                firstRows.filter((message) => JSON.stringify(message).includes('Finished both inspections.')).length,
                1,
            );
            assert.doesNotMatch(JSON.stringify(firstRows), /CONTROLLER_CHECKPOINT/);
            const summariesBefore = summaries;
            // Reload the same stored checkpoint under a high trigger so a second
            // automatic compaction cannot hide failure to reuse the original one.
            memory = new RollingMemory(storage, [gateway], { ...config, threshold: 1000000 });
            await session.sendMessage({
                content: 'LATER_CONTROLLER_GOAL: report the prior inspection outcome.',
                untilIdle: true,
            });
            assert.equal(workerPrompts.length, 4);
            assert.equal(summaries, summariesBefore);
            assert.match(workerPrompts[3], /CONTROLLER_CHECKPOINT/);
            assert.match(workerPrompts[3], /LATER_CONTROLLER_GOAL/);
            assert.doesNotMatch(workerPrompts[3], /INSPECTION_RESULT_1/);
            const after = await memory.getThreadById({ threadId });
            assert.deepEqual(after.metadata.htpCompactionCheckpoints[strategy], checkpoint);
            const finalRows = (await store.listMessages({ threadId, resourceId: thread.resourceId, perPage: false }))
                .messages;

            assert.equal(
                finalRows.filter((message) => JSON.stringify(message).includes('Later turn completed.')).length,
                1,
            );
            for (const row of firstRows)
                assert.ok(
                    finalRows.some((message) => message.id === row.id),
                    'the later turn preserves every earlier transcript row',
                );
        },
    );
}
