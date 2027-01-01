import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReadableStream } from 'node:stream/web';
import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { buildController } from '../dist/runtime/controller.js';
import { HookRuntime, HookSessions } from '../dist/runtime/hook-events.js';
import { DEFAULT_EXECUTION_SETTINGS } from '../dist/shared/execution-limits.js';

for (const mode of ['hidden', 'body', 'index', 'page']) {
    const hidden = mode === 'hidden';
    let kind = 'visible';

    if (mode === 'index') {
        kind = 'indexed';
    } else if (mode === 'page') {
        kind = 'paged';
    }

    const description = hidden
        ? 'admits a first delivery of hidden Code Mode lines'
        : `still pauses a reread of ${kind} Code Mode lines`;

    test(`native progress ${description}`, async (t) => {
        const directory = await mkdtemp(join(tmpdir(), 'htp-visible-progress-'));
        t.after(() => rm(directory, { recursive: true, force: true }));
        const fact = 'FIRST_HIDDEN_DELIVERY_FACT: preserve the deployment cooldown.';
        const visible = 'FIRST_VISIBLE_DELIVERY_FACT';

        for (const name of ['lead-a.ts', 'lead-b.ts']) {
            await writeFile(
                join(directory, name),
                [
                    visible,
                    ...Array.from(
                        { length: 220 },
                        (_, i) => `const item${i} = '${'ordinary source words '.repeat(5)}';`,
                    ),
                ].join('\n'),
            );
        }

        await writeFile(
            join(directory, 'hidden.ts'),
            Array.from({ length: 50 }, (_, i) => (i === 41 ? fact : `const hidden${i} = ${i};`)).join('\n'),
        );
        const storage = new LibSQLStore({ id: 'visible-progress', url: 'file::memory:' });
        const memory = new Memory({ storage, options: { semanticRecall: false, lastMessages: 100 } });
        const steps = [
            [
                'task_write',
                {
                    tasks: [
                        {
                            id: 'inspect',
                            content: 'Inspect source',
                            status: 'in_progress',
                            activeForm: 'Inspecting source',
                        },
                        { id: 'fix', content: 'Apply the fix', status: 'pending', activeForm: 'Applying the fix' },
                    ],
                },
            ],
            [
                'execute_typescript',
                {
                    code: "return await Promise.all([external_view({path:'lead-a.ts'}), external_view({path:'lead-b.ts'}), external_view({path:'hidden.ts'})]);",
                },
            ],
            ['task_complete', { id: 'inspect' }],
            ['task_update', { id: 'fix', status: 'in_progress' }],
            [
                'view',
                hidden
                    ? { path: 'hidden.ts', offset: 30, limit: 20 }
                    : {
                          path: mode === 'index' || mode === 'page' ? 'hidden.ts' : 'lead-a.ts',
                          offset: mode === 'page' ? 42 : 1,
                          limit: 1,
                      },
            ],
        ];

        if (mode === 'page') steps.splice(2, 0, ['execute_typescript', undefined]);
        let calls = 0;
        const prompts = [];
        const events = [];
        // Only external inference is scripted. Native controller tasks, workspace
        // views, QuickJS execution, projections and progress processors are real.
        const gateway = {
            id: 'mock',
            name: 'Visible progress fixture',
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
                doStream: async ({ prompt }) => {
                    prompts.push(JSON.stringify(prompt));
                    const index = calls++;
                    const step = steps[index];

                    if (mode === 'page' && index === 2) {
                        const batch = events.find((event) => event.type === 'tool_end' && event.result?.resultId);
                        assert.ok(batch);
                        const serialized = JSON.stringify(batch.result);
                        const line = serialized.indexOf(`42→${fact}`);
                        assert.ok(line > 0);
                        step[1] = { resultId: batch.result.resultId, offset: serialized.lastIndexOf('\\n', line) + 2 };
                    }

                    return {
                        stream: new ReadableStream({
                            start(stream) {
                                stream.enqueue({ type: 'stream-start', warnings: [] });

                                if (step) {
                                    stream.enqueue({
                                        type: 'tool-call',
                                        toolCallId: `visible-${index}`,
                                        toolName: step[0],
                                        input: JSON.stringify(step[1]),
                                    });
                                } else {
                                    stream.enqueue({ type: 'text-start', id: 'answer' });
                                    stream.enqueue({
                                        type: 'text-delta',
                                        id: 'answer',
                                        delta: 'The required evidence is available.',
                                    });
                                    stream.enqueue({ type: 'text-end', id: 'answer' });
                                }

                                stream.enqueue({
                                    type: 'finish',
                                    finishReason: step ? 'tool-calls' : 'stop',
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
            root: directory,
            trusted: true,
            sessions: new HookSessions(),
        });
        const built = buildController({
            controllerId: 'visible-progress',
            workspacePath: directory,
            workspaceName: 'Visible progress',
            storage,
            gitCoAuthor: () => '',
            systemPrompt: () => 'Inspect the source and apply the requested fix.',
            executionSettings: () => ({
                ...DEFAULT_EXECUTION_SETTINGS,
                executionMaxSteps: 20,
                executionMaxTokens: 1000,
                executionStagnantSteps: 3,
            }),
            externalFolders: () => [],
            customizations: {
                agents: [],
                skills: [],
                instructions: { always: [], nested: [], matching: [], manual: [], files: [] },
            },
            mcpTools: {},
            memory: { forModel: () => memory },
            agentMemory: { tools: () => ({}) },
            appVersion: 'fixture',
            defaultPermissions: {
                categories: { read: 'allow', edit: 'allow', execute: 'allow', other: 'allow' },
                tools: {},
            },
            gateways: [gateway],
            includeDefaultGateways: false,
            modelUseCount: { counts: {}, track() {} },
            hooks,
            lspSearchPaths: [],
            resolveAgentModel: () => undefined,
            codeMode: () => true,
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
        built.setDefaultModel('mock/visible-progress');
        await built.controller.init();
        const session = await built.controller.createSession({ id: 'visible-session', threadId: 'visible-session' });
        const unsubscribe = session.subscribe((event) => events.push(event));
        t.after(unsubscribe);
        await session.sendMessage({
            content: 'Inspect the files, update the tasks, and use the missing source evidence.',
            untilIdle: true,
        });
        assert.match(
            prompts[2],
            new RegExp(visible),
            'the first source fact is actually delivered in the native prompt',
        );

        if (mode === 'index') {
            assert.match(prompts[2], /1→const hidden0 = 0;/, 'the indexed source line was already delivered');
        }

        for (const prompt of prompts.slice(0, mode === 'page' ? 3 : 5))
            assert.equal(
                prompt.includes(fact),
                false,
                'stored hidden data must not be mistaken for earlier model delivery',
            );
        const batch = events.find((event) => event.type === 'tool_end' && event.result?.resultId);
        assert.ok(
            JSON.stringify(batch.result).includes(fact),
            'the complete hidden read exists in the real stored tool result',
        );
        assert.equal(
            events.some((event) => event.type === 'tool_end' && event.isError),
            false,
            'all native task and read operations must succeed',
        );

        if (hidden) {
            assert.equal(
                calls,
                7,
                'hidden source delivery admits inference, followed by one review of the still-open fix task',
            );
            assert.ok(prompts[5].includes(fact));
            assert.match(prompts[6], /Completion review:/);
            assert.match(prompts[6], /Apply the fix/);
            assert.equal(events.findLast((event) => event.type === 'agent_end').reason, 'complete');
        } else {
            if (mode === 'page') assert.ok(prompts[3].includes(fact), 'the real pager delivered the source fact');
            assert.equal(
                calls,
                mode === 'page' ? 6 : 5,
                'an already delivered range must not erase two preceding stagnant planning steps',
            );
            assert.equal(events.findLast((event) => event.type === 'agent_end').reason, 'error');
            assert.equal(events.findLast((event) => event.type === 'error').finishReason, 'tripwire');
        }
    });
}
