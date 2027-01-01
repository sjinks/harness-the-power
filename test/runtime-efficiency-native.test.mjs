import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Mastra } from '@mastra/core/mastra';
import { createCodingAgent } from '@mastra/core/coding-agent';
import { RequestContext } from '@mastra/core/request-context';
import { taskWriteTool, taskCompleteTool, TASK_STATE_TYPE } from '@mastra/core/tools';
import { LocalFilesystem, Workspace, createWorkspaceTools } from '@mastra/core/workspace';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { ReadReuseProcessor } from '../dist/runtime/read-reuse.js';
import { TaskCompletionProcessor } from '../dist/runtime/task-completion.js';
import { ExecutionProgressProcessor } from '../dist/runtime/execution-progress.js';
import { workspaceToolsConfig } from '../dist/runtime/tools.js';

const { ReadableStream } = globalThis;

const tool = (id, toolName, input) => ({ type: 'tool-call', toolCallId: id, toolName, input: JSON.stringify(input) });
const text = (value) => ({ type: 'text', text: value });

// Only the external model is scripted. Native task tools, file reads/writes,
// processor retries, memory storage and both generation transports are real.
function modelFor(decide) {
    const model = {
        specificationVersion: 'v2',
        provider: 'fixture',
        modelId: 'efficiency',
        supportedUrls: {},
        async doGenerate(options) {
            const content = await decide(options.prompt);

            return {
                content,
                finishReason: content.some((part) => part.type === 'tool-call') ? 'tool-calls' : 'stop',
                usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
                warnings: [],
            };
        },
        async doStream(options) {
            const response = await model.doGenerate(options);

            return {
                stream: new ReadableStream({
                    start(controller) {
                        controller.enqueue({ type: 'stream-start', warnings: [] });

                        for (const part of response.content) {
                            if (part.type === 'tool-call') {
                                controller.enqueue({
                                    type: 'tool-input-start',
                                    id: part.toolCallId,
                                    toolName: part.toolName,
                                });
                                controller.enqueue({
                                    type: 'tool-input-delta',
                                    id: part.toolCallId,
                                    delta: part.input,
                                });
                                controller.enqueue({ type: 'tool-input-end', id: part.toolCallId });
                                controller.enqueue(part);
                            } else {
                                controller.enqueue({ type: 'text-start', id: 'text' });
                                controller.enqueue({ type: 'text-delta', id: 'text', delta: part.text });
                                controller.enqueue({ type: 'text-end', id: 'text' });
                            }
                        }

                        controller.enqueue({
                            type: 'finish',
                            finishReason: response.finishReason,
                            usage: response.usage,
                        });
                        controller.close();
                    },
                }),
            };
        },
    };

    return model;
}

async function fixture(t, { decide, completion = false, maxSteps = 50 }) {
    const directory = await mkdtemp(join(tmpdir(), 'htp-efficiency-native-'));
    const storage = new LibSQLStore({ id: 'efficiency-fixture', url: 'file::memory:' });
    const workspace = new Workspace({
        filesystem: new LocalFilesystem({ basePath: directory }),
        tools: workspaceToolsConfig(),
    });
    const tools = await createWorkspaceTools(workspace);
    const rawPrompts = [];
    const guard = new TaskCompletionProcessor();
    const progress = new ExecutionProgressProcessor({ maxSteps, maxTokens: 0, stagnantSteps: 0 });
    const agent = createCodingAgent({
        id: 'efficiency-agent',
        name: 'Efficiency fixture',
        instructions: 'Fulfill the user request; respect genuine blockers.',
        workspace,
        memory: new Memory({ storage, options: { lastMessages: 100, semanticRecall: false } }),
        model: modelFor((prompt) => decide(prompt, directory)),
        tools: {
            view: tools.view,
            write_file: tools.write_file,
            task_write: taskWriteTool,
            task_complete: taskCompleteTool,
        },
        inputProcessors: [
            progress,
            {
                id: 'capture-raw-read-prompt',
                processLLMRequest: ({ prompt }) => {
                    rawPrompts.push(structuredClone(prompt));
                },
            },
            new ReadReuseProcessor(),
            ...(completion ? [guard] : []),
        ],
        outputProcessors: [progress, ...(completion ? [guard] : [])],
    });
    const mastra = new Mastra({ storage, agents: { agent } });
    const runId = randomUUID();
    t.after(async () => {
        const workflows = await storage.getStore('workflows');
        const deadline = Date.now() + 5_000;

        while (await workflows.getWorkflowRunById({ workflowName: 'agentic-loop', runId })) {
            assert.ok(Date.now() < deadline, 'native run cleanup must settle before storage closes');
            await delay(10);
        }

        await mastra.shutdown();
        await workspace.destroy?.();
        await storage.close();
        await rm(directory, { recursive: true, force: true });
    });
    const options = {
        runId,
        memory: { thread: 'efficiency-thread', resource: 'efficiency-resource' },
        maxSteps: 20,
        requestContext: new RequestContext([['controller', { sessionId: 'efficiency-thread' }]]),
    };

    return { directory, storage, agent: mastra.getAgent('agent'), options, rawPrompts };
}

test('native file rereads observe external edits and only duplicate in-context bodies shrink; stored results stay complete', async (t) => {
    const prompts = [];
    let calls = 0;
    const f = await fixture(t, {
        async decide(prompt, directory) {
            prompts.push(structuredClone(prompt));
            const index = calls++;
            // Model callback simulates an out-of-band edit, with no tool mutation
            // signal that a stale filesystem cache could use for invalidation.
            if (index === 1)
                await writeFile(
                    join(directory, 'sample.ts'),
                    `NEW_CONTENT_CANARY\n${'Fresh file content\n'.repeat(30)}`,
                );

            return index < 3 ? [tool(`read-${index}`, 'view', { path: 'sample.ts' })] : [text('Read complete.')];
        },
    });

    await writeFile(join(f.directory, 'sample.ts'), `OLD_CONTENT_CANARY\n${'Old file content\n'.repeat(30)}`);
    await f.agent.generate('Read sample.ts three times.', f.options);
    const results = (prompt) =>
        prompt
            .filter((message) => message.role === 'tool')
            .flatMap((message) => message.content)
            .filter((part) => part.toolName === 'view');
    const delivered = results(prompts.at(-1)).map((part) => part.output.value);
    assert.match(delivered[0], /OLD_CONTENT_CANARY/);
    assert.match(delivered[1], /NEW_CONTENT_CANARY/);
    assert.match(delivered[2], /earlier tool call "read-1"/);
    assert.equal(delivered[2].includes('NEW_CONTENT_CANARY'), false);
    assert.ok(
        Buffer.byteLength(JSON.stringify(prompts.at(-1))) < Buffer.byteLength(JSON.stringify(f.rawPrompts.at(-1))),
        'serialized outbound prompt must shrink',
    );
    const { messages } = await (
        await f.storage.getStore('memory')
    ).listMessages({ threadId: 'efficiency-thread', perPage: 100 });
    const saved = messages
        .flatMap((message) => message.content.parts ?? [])
        .filter((part) => part.type === 'tool-invocation' && part.toolInvocation.toolName === 'view')
        .map((part) => part.toolInvocation.result);

    assert.equal(saved.length, 3);
    assert.match(saved[0], /OLD_CONTENT_CANARY/);
    assert.match(saved[1], /NEW_CONTENT_CANARY/);
    assert.match(saved[2], /NEW_CONTENT_CANARY/, 'the duplicate full body remains in durable history');
});

for (const transport of ['generate', 'stream']) {
    test(`native ${transport} completion review continues an unfinished task through an actual edit and task completion`, async (t) => {
        for (const enabled of [false, true]) {
            const prompts = [];
            let calls = 0;
            const f = await fixture(t, {
                completion: enabled,
                decide(prompt) {
                    prompts.push(structuredClone(prompt));
                    const index = calls++;
                    if (index === 0)
                        return [
                            tool('plan', 'task_write', {
                                tasks: [
                                    {
                                        id: 'fix',
                                        content: 'Write result.txt',
                                        activeForm: 'Writing result.txt',
                                        status: 'in_progress',
                                    },
                                ],
                            }),
                        ];
                    if (index === 1) return [text('Validated the issue; the implementation remains undone.')];
                    if (index === 2 && JSON.stringify(prompt).includes('Completion review:'))
                        return [tool('edit', 'write_file', { path: 'result.txt', content: 'IMPLEMENTED_CANARY' })];
                    if (index === 3) return [tool('done', 'task_complete', { id: 'fix' })];

                    return [text('Implementation complete.')];
                },
            });
            const response = await f.agent[transport]('Validate and implement the fix.', f.options);
            if (transport === 'stream') await response.consumeStream();

            if (!enabled) {
                assert.equal(calls, 2);
                assert.match(await response.text, /implementation remains undone/);
                await assert.rejects(readFile(join(f.directory, 'result.txt'), 'utf8'), { code: 'ENOENT' });
                continue;
            }

            assert.equal(await readFile(join(f.directory, 'result.txt'), 'utf8'), 'IMPLEMENTED_CANARY');
            assert.equal(await response.finishReason, 'stop');
            assert.equal(await response.tripwire, undefined, 'a successful review is not a terminal processor pause');
            assert.equal(calls, 5, 'one completion review, then normal tool progression');
            assert.ok(JSON.stringify(prompts[2]).includes('Write result.txt'));
            const tasks = await (
                await f.storage.getStore('threadState')
            ).getState({ threadId: 'efficiency-thread', type: TASK_STATE_TYPE });

            assert.equal(tasks.find((task) => task.id === 'fix').status, 'completed');
        }
    });
}

test('completion review cannot renew or bypass the execution step budget', async (t) => {
    let calls = 0;
    const f = await fixture(t, {
        completion: true,
        maxSteps: 2,
        decide() {
            return calls++ === 0
                ? [
                      tool('plan', 'task_write', {
                          tasks: [
                              {
                                  id: 'fix',
                                  content: 'Implement the fix',
                                  activeForm: 'Implementing',
                                  status: 'pending',
                              },
                          ],
                      }),
                  ]
                : [text('Implementation remains undone.')];
        },
    });
    const response = await f.agent.generate('Implement the fix.', f.options);
    assert.equal(calls, 2, 'budget pause precedes a third model request');
    assert.match(response.tripwire.reason, /2-step budget was exhausted/);
});
