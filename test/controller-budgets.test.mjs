import assert from 'node:assert/strict';
import test from 'node:test';
import { ReadableStream } from 'node:stream/web';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { Memory } from '@mastra/memory';
import { LibSQLStore } from '@mastra/libsql';
import { Mastra } from '@mastra/core/mastra';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { buildController } from '../dist/runtime/controller.js';
import { HookRuntime, HookSessions } from '../dist/runtime/hook-events.js';
import { DEFAULT_EXECUTION_SETTINGS } from '../dist/shared/execution-limits.js';

for (const suspend of [false, true]) {
    test(
        suspend
            ? 'controller resume carries a native ceiling above 1000 and pauses at the configured budget'
            : 'controller run carries a native ceiling above 1000 and pauses at the configured budget',
        { timeout: 180_000 },
        async (t) => {
            const storage = new LibSQLStore({ id: 'controller-budget', url: 'file::memory:' });
            const memory = new Memory({ storage, options: { semanticRecall: false } });
            let calls = 0;
            let executions = 0;
            const budget = 10;
            const runIds = new Set();
            const events = [];
            const gateway = {
                id: 'mock',
                name: 'Budget fixture',
                handlesModel: (id) => id.startsWith('mock/'),
                getApiKey: async () => 'fixture',
                fetchProviders: async () => ({}),
                buildUrl: () => undefined,
                resolveLanguageModel: ({ modelId }) => ({
                    specificationVersion: 'v2',
                    provider: 'mock',
                    modelId,
                    supportedUrls: {},
                    doGenerate: async () => {
                        throw new Error('Streaming fixture only');
                    },
                    doStream: async () => {
                        const index = ++calls;

                        if (suspend && index === 4) {
                            assert.ok(
                                events.some((event) => event.type === 'tool_suspended'),
                                'The next model request must follow a real controller suspension.',
                            );
                        }

                        return {
                            stream: new ReadableStream({
                                start(stream) {
                                    stream.enqueue({ type: 'stream-start', warnings: [] });
                                    stream.enqueue({
                                        type: 'tool-call',
                                        toolCallId: `inspect-${index}`,
                                        toolName: 'inspect',
                                        input: JSON.stringify({ index }),
                                    });
                                    stream.enqueue({
                                        type: 'finish',
                                        finishReason: 'tool-calls',
                                        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                                    });
                                    stream.close();
                                },
                            }),
                        };
                    },
                }),
            };
            const hooks = new HookRuntime({
                set: { always: [], workspace: [] },
                agentHooks: new Map(),
                agents: new Map(),
                root: tmpdir(),
                trusted: true,
                sessions: new HookSessions(),
            });
            const built = buildController({
                controllerId: 'budget-controller',
                workspaceName: 'Budget fixture',
                storage,
                gitCoAuthor: () => '',
                systemPrompt: () => 'Inspect until the execution budget pauses.',
                executionSettings: () => ({
                    ...DEFAULT_EXECUTION_SETTINGS,
                    executionMaxSteps: budget,
                    executionMaxTokens: 1_000_000,
                    executionStagnantSteps: 10_000,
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
                        description: 'Inspect another synthetic item',
                        inputSchema: z.object({ index: z.number() }),
                        suspendSchema: z.object({ question: z.string() }),
                        resumeSchema: z.object({ approved: z.boolean() }),
                        execute: async ({ index }, context) => {
                            if (suspend && index === 3 && context.agent.resumeData?.approved !== true) {
                                return context.agent.suspend({ question: 'Continue inspecting?' });
                            }

                            executions += 1;

                            return `New evidence ${index}`;
                        },
                    }),
                },
                // These adapters omit compaction and saved agent memories; native thread memory stays real.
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
            // Observe the real SDK call without changing it, so both paths can check the native ceiling
            // independently of the smaller execution budget used to keep this test fast.
            const method = suspend ? 'resumeStream' : 'stream';
            const originalStream = built.agent[method];
            const streamCalls = t.mock.method(built.agent, method, function (data, options) {
                return originalStream.call(this, data, options);
            });

            t.after(async () => {
                await built.controller.destroy();

                try {
                    const workflows = await storage.getStore('workflows');

                    for (const runId of runIds) {
                        const deadline = performance.now() + 5000;

                        while (await workflows.getWorkflowRunById({ workflowName: 'agentic-loop', runId })) {
                            assert.ok(performance.now() < deadline, 'terminal workflow cleanup must settle');
                            await delay(10);
                        }
                    }
                } finally {
                    await mastra.shutdown();
                }
            });
            built.setDefaultModel('mock/budget');
            await built.controller.init();
            const session = await built.controller.createSession({ id: 'budget-session', threadId: 'budget-session' });
            const threadId = session.thread.getId();
            await built.agent.setObjective('Inspect all required items.', { threadId });
            const unsubscribe = session.subscribe((event) => {
                events.push(event);
                const runId = session.run.getRunId();
                if (runId) runIds.add(runId);
            });

            t.after(unsubscribe);
            await session.sendMessage({ content: 'Inspect all required items.', untilIdle: true });

            if (suspend) {
                const suspended = events.find((event) => event.type === 'tool_suspended');
                assert.ok(suspended, 'the third tool must suspend through the controller after two completed steps');
                assert.equal(calls, 3);
                await session.respondToToolSuspension({
                    toolCallId: suspended.toolCallId,
                    resumeData: { approved: true },
                });
            }

            assert.ok(streamCalls.mock.callCount() > 0, 'the controller must invoke the SDK');

            for (const call of streamCalls.mock.calls) {
                assert.ok(call.arguments[1].maxSteps > 1000, 'run must exceed the old ceiling');
            }

            // Native resume starts a fresh processor execution: three calls precede it, then it spends its allowance.
            const expectedCalls = suspend ? 3 + budget : budget;
            assert.equal(
                calls,
                expectedCalls,
                'the controller must let the guard exhaust its allowance and save the pause',
            );
            assert.equal(executions, expectedCalls);
            const goal = await built.agent.getObjective({ threadId });
            assert.equal(goal.status, 'paused');
            assert.match(goal.pausedReason, new RegExp(`${budget}-step budget was exhausted`));
        },
    );
}
