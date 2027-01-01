import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ReadableStream } from 'node:stream/web';
import test from 'node:test';
import { Agent } from '@mastra/core/agent';
import { ModelRouterLanguageModel } from '@mastra/core/llm';
import { createTool } from '@mastra/core/tools';
import { LibSQLStore } from '@mastra/libsql';
import { z } from 'zod';
import { RollingMemory } from '../dist/runtime/rolling-compaction.js';

const text = (value) => ({ type: 'text', text: value });
const toolCall = (id, input) => ({
    type: 'tool-call',
    toolCallId: id,
    toolName: 'inspect',
    input: JSON.stringify(input),
});

function streamedModel(decide) {
    const model = {
        specificationVersion: 'v2',
        provider: 'fixture',
        modelId: 'rolling',
        supportedUrls: {},
        async doGenerate() {
            throw new Error('Rolling compaction must use the streaming model path');
        },
        async doStream(options) {
            const content = await decide(options.prompt);

            return {
                stream: new ReadableStream({
                    start(controller) {
                        controller.enqueue({ type: 'stream-start', warnings: [] });

                        for (const part of content) {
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
                            finishReason: content.some((part) => part.type === 'tool-call') ? 'tool-calls' : 'stop',
                            usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
                        });
                        controller.close();
                    },
                }),
            };
        },
    };

    return model;
}

function gateway(resolveLanguageModel) {
    return {
        id: 'fixture',
        name: 'Rolling compaction fixture',
        handlesModel: (id) => id.startsWith('fixture/'),
        getApiKey: async () => 'fixture',
        fetchProviders: async () => ({}),
        buildUrl: () => undefined,
        resolveLanguageModel: ({ modelId }) => resolveLanguageModel(modelId),
    };
}

async function checkpointFixture(t, strategy, resolve, options = {}, MemoryType = RollingMemory) {
    const storage = new LibSQLStore({ id: randomUUID(), url: 'file::memory:' });
    t.after(() => storage.close());
    const modelGateway = gateway(resolve);
    const config = {
        strategy,
        modelId: 'fixture/worker',
        summaryModelId: 'fixture/summary',
        budget: 12_000,
        threshold: 10_000,
        keepRecentTokens: 0,
        ...options,
    };
    const memory = new MemoryType(storage, [modelGateway], config);
    const threadId = randomUUID();
    const resourceId = randomUUID();
    await memory.createThread({ threadId, resourceId });
    const message = (id, role, value, second, metadata) => ({
        id,
        role,
        threadId,
        resourceId,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, second)),
        content: { format: 2, parts: [text(value)], ...(metadata ? { metadata } : {}) },
    });

    return { storage, memory, modelGateway, threadId, resourceId, message, config };
}

for (const strategy of ['pi', 'codex']) {
    test(`${strategy} compacts later turns while an earlier invocation never terminates`, async (t) => {
        const f = await checkpointFixture(t, strategy, () =>
            streamedModel(async () => [text('Independent work summary.')]),
        );
        const open = f.message('abandoned-call', 'assistant', '', 0);
        open.content.parts = [
            {
                type: 'tool-invocation',
                toolInvocation: {
                    state: 'call',
                    toolCallId: 'abandoned',
                    toolName: 'inspect',
                    args: {},
                },
            },
        ];
        await f.memory.saveMessages({
            messages: [
                open,
                f.message('independent-user', 'user', 'A later independent task.', 1),
                f.message('independent-answer', 'assistant', 'A later independent result.', 2),
                f.message('latest-user', 'user', 'Current task.', 3),
                f.message('latest-answer', 'assistant', 'Current result.', 4),
            ],
        });
        assert.equal(await f.memory.compact(f.threadId, f.resourceId), true);
        let context = await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId });
        assert(context.messages.some((m) => m.id === open.id));
        assert(!context.messages.some((m) => m.id === 'independent-answer'));
        await f.memory.saveMessages({
            messages: [
                f.message('next-user', 'user', 'Another independent task.', 5),
                f.message('next-answer', 'assistant', 'Another independent result.', 6),
            ],
        });
        assert.equal(await f.memory.compact(f.threadId, f.resourceId), true);
        context = await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId });
        assert(context.messages.some((m) => m.id === open.id));
        assert(!context.messages.some((m) => m.id === 'latest-answer'));
    });

    for (const terminal of ['result', 'output-error', 'output-denied']) {
        test(`${strategy} retains unfinished cross-row exchanges until every call reaches ${terminal}`, async (t) => {
            const prompts = [];
            const f = await checkpointFixture(t, strategy, () =>
                streamedModel(async (prompt) => {
                    prompts.push(JSON.stringify(prompt));

                    return [text('Earlier work is complete.')];
                }),
            );
            const invocation = (id, callId, state, second) => {
                const row = f.message(id, 'assistant', '', second);
                row.content.parts = [
                    {
                        type: 'tool-invocation',
                        toolInvocation: {
                            state,
                            toolCallId: callId,
                            toolName: 'inspect',
                            args: {},
                            ...(state === 'result' ? { result: 'done' } : {}),
                            ...(state === 'output-error' ? { errorText: 'inspection failed' } : {}),
                        },
                    },
                ];

                return row;
            };
            const protectedRows = [
                invocation('open-a', 'a', 'call', 2),
                invocation('open-b', 'b', 'call', 3),
                f.message('unrelated-signal', 'signal', 'UNFINISHED_SIGNAL_CANARY', 4),
                invocation('closed-a', 'a', 'result', 5),
            ];

            await f.memory.saveMessages({
                messages: [
                    f.message('older-user', 'user', 'Older task.', 0),
                    f.message('older-answer', 'assistant', 'Older completed work.', 1),
                    ...protectedRows,
                    f.message('middle-user', 'user', 'First independent request.', 6),
                    f.message('middle-answer', 'assistant', 'First independent answer.', 7),
                    f.message('newer-user', 'user', 'Later independent request.', 8),
                    f.message('newer-answer', 'assistant', 'Later independent answer.', 9),
                ],
            });
            assert.equal(await f.memory.compact(f.threadId, f.resourceId), true);
            const context = await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId });
            for (const row of protectedRows)
                assert(
                    context.messages.some((m) => m.id === row.id),
                    row.id,
                );
            assert(!prompts[0].includes('UNFINISHED_SIGNAL_CANARY'));
            // Retained user requests may appear as bounded summary references;
            // they must never become covered checkpoint history.
            const initialThread = await f.memory.getThreadById({ threadId: f.threadId, resourceId: f.resourceId });
            const initialCovered = initialThread.metadata.htpCompactionCheckpoints[strategy].summarizedMessageIds;
            for (const row of protectedRows) assert(!initialCovered.includes(row.id), row.id);
            assert(initialCovered.includes('middle-answer'), 'an intervening completed turn can compact independently');

            await f.memory.saveMessages({
                messages: [
                    invocation('closed-b', 'b', terminal, 10),
                    f.message('final-user', 'user', 'Latest task.', 11),
                    f.message('final-answer', 'assistant', 'Latest completed answer.', 12),
                ],
            });
            assert.equal(await f.memory.compact(f.threadId, f.resourceId), true);
            const thread = await f.memory.getThreadById({ threadId: f.threadId, resourceId: f.resourceId });
            const covered = thread.metadata.htpCompactionCheckpoints[strategy].summarizedMessageIds;
            for (const id of [...protectedRows.map((m) => m.id), 'closed-b']) assert(covered.includes(id), id);
        });
    }

    for (const retainedSource of ['active', 'pinned']) {
        test(`${strategy} retains the whole cross-row exchange when its result is ${retainedSource}`, async (t) => {
            const f = await checkpointFixture(t, strategy, () => streamedModel(async () => [text('Earlier summary.')]));
            const call = f.message('exchange-call', 'assistant', '', 2);
            call.content.parts = [
                {
                    type: 'tool-invocation',
                    toolInvocation: {
                        state: 'call',
                        toolCallId: 'exchange',
                        toolName: 'inspect',
                        args: {},
                    },
                },
            ];
            const result = f.message(
                'exchange-result',
                'assistant',
                '',
                4,
                retainedSource === 'pinned' ? { pinned: true } : undefined,
            );

            result.content.parts = [
                {
                    type: 'tool-invocation',
                    toolInvocation: {
                        state: 'result',
                        toolCallId: 'exchange',
                        toolName: 'inspect',
                        args: {},
                        result: 'done',
                    },
                },
            ];
            await f.memory.saveMessages({
                messages: [
                    f.message('older-user', 'user', 'Older task.', 0),
                    f.message('older-answer', 'assistant', 'Older answer.', 1),
                    call,
                    f.message('exchange-signal', 'signal', 'Interleaved event.', 3),
                    result,
                    f.message('latest-user', 'user', 'Latest task.', 5),
                    f.message('latest-answer', 'assistant', 'Latest answer.', 6),
                ],
            });
            assert.equal(
                await f.memory.compact(
                    f.threadId,
                    f.resourceId,
                    undefined,
                    retainedSource === 'active' ? { activeMessageIds: [result.id] } : {},
                ),
                true,
            );
            const context = await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId });

            for (const id of ['exchange-call', 'exchange-signal', 'exchange-result']) {
                assert(
                    context.messages.some((m) => m.id === id),
                    id,
                );
            }
        });
    }
}

test('incremental compaction persistence honors transcript transforms without redacting the live worker result', async (t) => {
    const summaryPrompts = [];
    let workerCalls = 0;
    const f = await checkpointFixture(
        t,
        'pi',
        (modelId) =>
            streamedModel(async (prompt) => {
                const serialized = JSON.stringify(prompt);

                if (modelId === 'summary') {
                    summaryPrompts.push(serialized);

                    return [text('The inspection has a redacted stored result.')];
                }

                workerCalls += 1;
                if (workerCalls <= 2)
                    return [
                        toolCall(`redacted-call-${workerCalls}`, {
                            index: workerCalls,
                            secret: 'SYNTHETIC_PRIVATE_INPUT',
                        }),
                    ];
                assert.match(
                    serialized,
                    /SYNTHETIC_PRIVATE_OUTPUT/,
                    'the current tool result remains available to its worker',
                );

                return [text('Finished the inspections.')];
            }),
        { threshold: 80, keepRecentTokens: 1 },
    );
    const agent = new Agent({
        id: randomUUID(),
        name: 'Transcript transform fixture',
        instructions: 'Inspect two items.',
        model: new ModelRouterLanguageModel('fixture/worker', [f.modelGateway]),
        memory: f.memory,
        tools: {
            inspect: createTool({
                id: 'inspect',
                description: 'Inspect an item.',
                inputSchema: z.object({ index: z.number(), secret: z.string() }),
                execute: async () => `SYNTHETIC_PRIVATE_OUTPUT ${'detail '.repeat(500)}`,
                transform: {
                    transcript: {
                        input: ({ input }) => ({ index: input.index }),
                        output: () => 'STORED_REDACTED_RESULT',
                    },
                },
            }),
        },
    });
    const output = await agent.stream('Inspect the first two items.', {
        memory: { thread: f.threadId, resource: f.resourceId },
        maxSteps: 4,
    });

    await output.consumeStream();
    assert.equal(await output.text, 'Finished the inspections.');
    assert(summaryPrompts.length > 0, 'the redacted response becomes eligible for actual compaction');

    for (const prompt of summaryPrompts) {
        assert.doesNotMatch(prompt, /SYNTHETIC_PRIVATE_INPUT|SYNTHETIC_PRIVATE_OUTPUT/);
        assert.match(prompt, /STORED_REDACTED_RESULT/);
    }

    const stored = await f.memory.recall({ threadId: f.threadId, resourceId: f.resourceId, perPage: 100 });
    assert.doesNotMatch(JSON.stringify(stored.messages), /SYNTHETIC_PRIVATE_INPUT|SYNTHETIC_PRIVATE_OUTPUT/);
    assert.match(JSON.stringify(stored.messages), /STORED_REDACTED_RESULT/);
});

for (const strategy of ['pi', 'codex']) {
    test(`${strategy} advances a checkpoint when an earlier retained message becomes eligible`, async (t) => {
        const f = await checkpointFixture(
            t,
            strategy,
            () => streamedModel(async () => [text('A complete continuation checkpoint.')]),
            {
                keepRecentTokens: strategy === 'codex' ? 30 : 0,
            },
        );
        const stateMetadata = { signal: { type: 'state', metadata: { state: { id: 'screen', mode: 'snapshot' } } } };
        const firstRetained = f.message(
            'first-retained',
            strategy === 'codex' ? 'user' : 'signal',
            'FIRST_RETAINED_CANARY',
            2,
            strategy === 'pi' ? stateMetadata : undefined,
        );

        if (strategy === 'codex') {
            // Configure enough room for one such request, so later requests
            // can displace it independently of the model's token overhead.
            f.memory = new RollingMemory(f.storage, [f.modelGateway], {
                ...f.config,
                keepRecentTokens: f.memory.countMessages([firstRetained], 'fixture/worker'),
            });
        }

        await f.memory.saveMessages({
            messages: [
                f.message('old-user', 'user', 'Original task requirements. '.repeat(40), 0),
                f.message('old-answer', 'assistant', 'Original work result.', 1),
                firstRetained,
                f.message('after-retained', 'assistant', 'A result after the retained message. '.repeat(40), 3),
                f.message('first-tail', 'assistant', 'Latest result.', 4),
            ],
        });
        assert.equal(await f.memory.compact(f.threadId, f.resourceId), true);
        assert(
            (await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId })).messages.some(
                (m) => m.id === firstRetained.id,
            ),
        );
        const added =
            strategy === 'pi'
                ? [
                      f.message('new-state', 'signal', 'NEW_SNAPSHOT_CANARY', 5, stateMetadata),
                      f.message('new-tail', 'assistant', 'New result.', 6),
                  ]
                : Array.from({ length: 4 }, (_, i) => [
                      f.message(`new-user-${i}`, 'user', `NEW_RETAINED_CANARY_${i}`, 5 + i * 2),
                      f.message(`new-answer-${i}`, 'assistant', `New result ${i}.`, 6 + i * 2),
                  ]).flat();

        await f.memory.saveMessages({ messages: added });
        assert.equal(
            await f.memory.compact(f.threadId, f.resourceId),
            true,
            'unchanged source history permits a second checkpoint',
        );
        const thread = await f.memory.getThreadById({ threadId: f.threadId, resourceId: f.resourceId });
        const ids = thread.metadata.htpCompactionCheckpoints[strategy].summarizedMessageIds;
        assert(ids.includes(firstRetained.id), 'the earlier retained row has now been summarized');
        const stored = await f.memory.recall({ threadId: f.threadId, resourceId: f.resourceId, perPage: 100 });
        assert.deepEqual(
            ids,
            stored.messages.filter((m) => ids.includes(m.id)).map((m) => m.id),
        );
        const context = await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId });
        assert.equal(context.hasObservations, true, 'the newly committed digest validates on reload');
        assert(!context.messages.some((m) => m.id === firstRetained.id));
    });
}

for (const strategy of ['pi', 'codex']) {
    for (const correctionTiming of ['between steps', 'during replacement', 'after deletion']) {
        test(`${strategy} restores corrected covered history ${correctionTiming} without undoing unrelated pruning`, async (t) => {
            let workerCalls = 0;
            let summaryCalls = 0;
            let f;
            const correct = async () =>
                correctionTiming === 'after deletion'
                    ? f.memory.deleteMessages(['covered-user'])
                    : f.memory.saveMessages({
                          messages: [
                              f.message(
                                  'covered-user',
                                  'user',
                                  'CORRECTED_REQUIREMENT_CANARY: use the supplied test command.',
                                  0,
                              ),
                          ],
                      });

            class FilteredMemory extends RollingMemory {
                async getInputProcessors(...args) {
                    const processors = await super.getInputProcessors(...args);
                    const projectionIndex = processors.findIndex((p) => p.id === 'htp-rolling-compaction-projection');
                    const externalFilter = {
                        id: 'unrelated-pruning-fixture',
                        processInput: ({ messageList }) => {
                            messageList.removeByIds(['other-pruned'], { pruned: true });

                            return messageList;
                        },
                    };
                    const ownershipCheck = {
                        id: 'live-ownership-fixture',
                        processInputStep: ({ messageList, stepNumber }) => {
                            if (stepNumber === 1) {
                                const sources = messageList.makeMessageSourceChecker();
                                assert(
                                    messageList.get.input
                                        .db()
                                        .some((m) => JSON.stringify(m).includes('LIVE_INPUT_CANARY')),
                                );
                                const response = messageList.get.response
                                    .db()
                                    .find((m) => JSON.stringify(m).includes('LIVE_TOOL_RESULT_CANARY'));

                                assert(
                                    response && sources.output.has(response.id),
                                    'the current tool response retains response ownership',
                                );
                            }

                            return messageList;
                        },
                    };

                    return [
                        ...processors.slice(0, projectionIndex),
                        externalFilter,
                        ...processors.slice(projectionIndex),
                        ownershipCheck,
                    ];
                }
            }
            f = await checkpointFixture(
                t,
                strategy,
                (modelId) =>
                    streamedModel(async (prompt) => {
                        const serialized = JSON.stringify(prompt);

                        if (modelId === 'summary') {
                            summaryCalls += 1;
                            if (workerCalls > 0 && correctionTiming === 'during replacement') await correct();

                            return [text('STALE_CHECKPOINT_CANARY: the original requirement was summarized.')];
                        }

                        workerCalls += 1;

                        if (workerCalls === 1) {
                            assert.match(serialized, /STALE_CHECKPOINT_CANARY/);
                            assert.doesNotMatch(
                                serialized,
                                /ORIGINAL_REQUIREMENT_CANARY|OTHER_PROCESSOR_PRUNED_CANARY/,
                            );

                            return [toolCall('correction-inspection', { index: 1 })];
                        }

                        if (correctionTiming === 'after deletion')
                            assert.doesNotMatch(serialized, /CORRECTED_REQUIREMENT_CANARY/);
                        else assert.match(serialized, /CORRECTED_REQUIREMENT_CANARY/);
                        assert.match(serialized, /SURVIVING_HISTORY_CANARY/);
                        assert.match(serialized, /LIVE_INPUT_CANARY/);
                        assert.match(serialized, /LIVE_TOOL_RESULT_CANARY/);
                        assert.doesNotMatch(
                            serialized,
                            /STALE_CHECKPOINT_CANARY|ORIGINAL_REQUIREMENT_CANARY|OTHER_PROCESSOR_PRUNED_CANARY/,
                        );

                        return [text('Used the corrected requirement.')];
                    }),
                {
                    threshold: correctionTiming === 'during replacement' ? 300 : 10_000,
                    keepRecentTokens: strategy === 'codex' ? 30 : 0,
                },
                FilteredMemory,
            );
            await f.memory.saveMessages({
                messages: [
                    f.message('covered-user', 'user', 'ORIGINAL_REQUIREMENT_CANARY '.repeat(40), 0),
                    f.message(
                        'covered-answer',
                        'assistant',
                        'SURVIVING_HISTORY_CANARY: an earlier inspection result. '.repeat(40),
                        1,
                    ),
                    f.message('tail-user', 'user', 'Continue checking.', 2),
                    f.message('tail-answer', 'assistant', 'Latest result.', 3),
                    f.message('other-pruned', 'signal', 'OTHER_PROCESSOR_PRUNED_CANARY', 4, { pinned: true }),
                ],
            });
            assert.equal(await f.memory.compact(f.threadId, f.resourceId), true);
            const callsBeforeRun = summaryCalls;
            const agent = new Agent({
                id: randomUUID(),
                name: 'Live correction fixture',
                instructions: 'Use current requirements.',
                model: new ModelRouterLanguageModel('fixture/worker', [f.modelGateway]),
                memory: f.memory,
                tools: {
                    inspect: createTool({
                        id: 'inspect',
                        description: 'Inspect current requirements.',
                        inputSchema: z.object({ index: z.number() }),
                        execute: async () => {
                            if (correctionTiming !== 'during replacement') await correct();

                            if (correctionTiming === 'during replacement') {
                                // Supply newly eligible stored evidence so replacement
                                // sampling actually runs before the covered row is edited.
                                await f.memory.saveMessages({
                                    messages: [
                                        f.message(
                                            'replacement-evidence',
                                            'assistant',
                                            'Additional completed inspection evidence.',
                                            10,
                                        ),
                                    ],
                                });
                            }

                            return `LIVE_TOOL_RESULT_CANARY ${correctionTiming === 'during replacement' ? 'detail '.repeat(600) : 'done'}`;
                        },
                    }),
                },
            });
            const output = await agent.stream('LIVE_INPUT_CANARY: continue with the corrected requirement.', {
                memory: { thread: f.threadId, resource: f.resourceId },
                maxSteps: 2,
            });

            await output.consumeStream();
            assert.equal(await output.text, 'Used the corrected requirement.');
            assert.equal(workerCalls, 2);
            if (correctionTiming === 'during replacement')
                assert(summaryCalls > callsBeforeRun, 'the correction occurs inside actual replacement sampling');
            const stored = await f.memory.recall({ threadId: f.threadId, resourceId: f.resourceId, perPage: 100 });
            if (correctionTiming === 'after deletion') assert(!stored.messages.some((m) => m.id === 'covered-user'));
            else assert.match(JSON.stringify(stored.messages), /CORRECTED_REQUIREMENT_CANARY/);
            assert.match(
                JSON.stringify(stored.messages),
                /OTHER_PROCESSOR_PRUNED_CANARY/,
                'unrelated live pruning does not delete its original stored row',
            );
        });
    }
}

test('a corrected response pruned earlier in the same loop retains its response ID and ownership when restored', async (t) => {
    let f;
    let calls = 0;
    let editedResponseId;
    let rejectReplacement = false;
    class ResponseMemory extends RollingMemory {
        async getInputProcessors(...args) {
            return [
                ...(await super.getInputProcessors(...args)),
                {
                    id: 'restored-response-ownership-fixture',
                    processInputStep: ({ messageList, stepNumber }) => {
                        if (stepNumber === 3) {
                            const restored = messageList.get.response.db().filter((m) => m.id === editedResponseId);
                            assert.equal(restored.length, 1);
                            assert.match(JSON.stringify(restored[0]), /RESTORED_RESPONSE_CORRECTION/);
                            assert(messageList.makeMessageSourceChecker().output.has(editedResponseId));
                        }

                        return messageList;
                    },
                },
            ];
        }
    }
    f = await checkpointFixture(
        t,
        'pi',
        (modelId) =>
            streamedModel(async (prompt) => {
                if (modelId === 'summary') return [text(rejectReplacement ? '' : 'PRUNED_RESPONSE_CHECKPOINT')];
                calls += 1;

                if (calls <= 3) {
                    if (calls === 3) {
                        assert.match(JSON.stringify(prompt), /PRUNED_RESPONSE_CHECKPOINT/);
                        assert.doesNotMatch(JSON.stringify(prompt), /FIRST_RESPONSE_ORIGINAL/);
                    }

                    return [toolCall(`restore-response-${calls}`, { index: calls })];
                }

                assert.match(JSON.stringify(prompt), /RESTORED_RESPONSE_CORRECTION/);
                assert.match(JSON.stringify(prompt), /CURRENT_RESPONSE_INPUT/);
                assert.doesNotMatch(JSON.stringify(prompt), /PRUNED_RESPONSE_CHECKPOINT|FIRST_RESPONSE_ORIGINAL/);

                return [text('Recovered the corrected response.')];
            }),
        { threshold: 80, keepRecentTokens: 0 },
        ResponseMemory,
    );
    const agent = new Agent({
        id: randomUUID(),
        name: 'Response restoration fixture',
        instructions: 'Inspect three items.',
        model: new ModelRouterLanguageModel('fixture/worker', [f.modelGateway]),
        memory: f.memory,
        tools: {
            inspect: createTool({
                id: 'inspect',
                description: 'Inspect an item.',
                inputSchema: z.object({ index: z.number() }),
                execute: async ({ index }) => {
                    if (index === 3) {
                        const stored = await f.memory.recall({
                            threadId: f.threadId,
                            resourceId: f.resourceId,
                            perPage: 100,
                        });
                        const earlier = stored.messages.find((m) =>
                            m.content.parts.some(
                                (p) =>
                                    p.type === 'tool-invocation' &&
                                    p.toolInvocation.toolCallId === 'restore-response-1',
                            ),
                        );

                        assert(earlier);
                        editedResponseId = earlier.id;
                        await f.memory.saveMessages({
                            messages: [
                                {
                                    ...earlier,
                                    content: {
                                        ...earlier.content,
                                        parts: earlier.content.parts.map((p) =>
                                            p.type === 'tool-invocation'
                                                ? {
                                                      ...p,
                                                      toolInvocation: {
                                                          ...p.toolInvocation,
                                                          result: 'RESTORED_RESPONSE_CORRECTION',
                                                      },
                                                  }
                                                : p,
                                        ),
                                    },
                                },
                            ],
                        });
                        rejectReplacement = true;
                    }

                    return `${index === 1 ? 'FIRST_RESPONSE_ORIGINAL' : 'CURRENT_TOOL_RESPONSE'} ${'detail '.repeat(500)}`;
                },
            }),
        },
    });
    const output = await agent.stream('CURRENT_RESPONSE_INPUT: inspect all three items.', {
        memory: { thread: f.threadId, resource: f.resourceId },
        maxSteps: 4,
    });

    await output.consumeStream();
    assert.equal(await output.text, 'Recovered the corrected response.');
    assert.equal(calls, 4);
    const stored = await f.memory.recall({ threadId: f.threadId, resourceId: f.resourceId, perPage: 100 });
    assert.equal(stored.messages.filter((m) => m.id === editedResponseId).length, 1);
    assert.match(
        JSON.stringify(stored.messages.find((m) => m.id === editedResponseId)),
        /RESTORED_RESPONSE_CORRECTION/,
    );
});

test('an active input also remembered under a covered stored ID remains visible', async (t) => {
    const f = await checkpointFixture(t, 'pi', (modelId) =>
        streamedModel(async (prompt) => {
            if (modelId === 'summary') return [text('The historical request was summarized.')];
            assert.match(JSON.stringify(prompt), /REUSED_INPUT_CANARY/);

            return [text('Applied the current input.')];
        }),
    );

    await f.memory.saveMessages({
        messages: [
            f.message('reused-input', 'user', 'REUSED_INPUT_CANARY', 0),
            f.message('old-result', 'assistant', 'A historical inspection result.', 1),
            f.message('tail', 'assistant', 'A recent result.', 2),
        ],
    });
    assert.equal(await f.memory.compact(f.threadId, f.resourceId), true);
    const agent = new Agent({
        id: randomUUID(),
        name: 'Reused input ID fixture',
        instructions: 'Follow the current request.',
        model: new ModelRouterLanguageModel('fixture/worker', [f.modelGateway]),
        memory: f.memory,
    });
    const output = await agent.stream([f.message('reused-input', 'user', 'REUSED_INPUT_CANARY', 0)], {
        memory: { thread: f.threadId, resource: f.resourceId },
        maxSteps: 1,
    });

    await output.consumeStream();
    assert.match(await output.text, /Applied the current input\.$/);
});

test('one user request with multiple large tool steps checkpoints sealed earlier results before the next inference', async (t) => {
    const storage = new LibSQLStore({ id: randomUUID(), url: 'file::memory:' });
    t.after(() => storage.close());
    const summaryCalls = [];
    let workerCalls = 0;
    const modelGateway = gateway((modelId) => {
        if (modelId === 'summary') {
            return streamedModel(async (prompt) => {
                summaryCalls.push(JSON.stringify(prompt));

                return [
                    text('Goal: inspect all items. Progress: completed one inspection with exact output retained.'),
                ];
            });
        }

        return streamedModel(async (prompt) => {
            const serialized = JSON.stringify(prompt);
            workerCalls += 1;
            if (workerCalls === 1) return [toolCall('first-inspection', { index: 1 })];
            if (workerCalls === 2) return [toolCall('second-inspection', { index: 2 })];

            if (workerCalls === 3) {
                assert.match(
                    serialized,
                    /Goal: inspect all items/,
                    'the next worker inference sees a checkpoint made from prior sealed tool results',
                );
                assert.ok(
                    serialized.indexOf('Goal: inspect all items') < serialized.indexOf('ACTIVE_GOAL_CANARY'),
                    'the Pi checkpoint appears before the active user request',
                );
                assert.match(serialized, /second inspection full result/);

                return [text('Finished both inspections.')];
            }

            throw new Error('Unexpected worker inference');
        });
    });
    const memory = new RollingMemory(storage, [modelGateway], {
        strategy: 'pi',
        modelId: 'fixture/worker',
        summaryModelId: 'fixture/summary',
        budget: 2_000,
        threshold: 80,
        keepRecentTokens: 1,
    });
    const agent = new Agent({
        id: 'rolling-loop-worker',
        name: 'Rolling loop worker',
        instructions: 'Inspect every item and report completion.',
        model: new ModelRouterLanguageModel('fixture/worker', [modelGateway]),
        memory,
        tools: {
            inspect: createTool({
                id: 'inspect',
                description: 'Return the full inspection output for an item.',
                inputSchema: z.object({ index: z.number() }),
                execute: async ({ index }) =>
                    `${index === 1 ? 'first' : 'second'} inspection full result ${'detail '.repeat(700)}`,
            }),
        },
    });
    const threadId = 'rolling-loop-thread';
    const resourceId = 'rolling-loop-resource';
    const result = await agent.stream('ACTIVE_GOAL_CANARY: Inspect item one and then item two.', {
        memory: { thread: threadId, resource: resourceId },
        maxSteps: 5,
    });

    await result.consumeStream();
    assert.match(await result.text, /Finished both inspections/);
    assert.ok(workerCalls >= 3);

    const raw = await memory.getContext({ threadId, resourceId });
    const persisted = await memory.recall({ threadId, resourceId, perPage: 100 });
    const rawText = JSON.stringify(persisted.messages);
    assert.match(rawText, /first inspection full result/);
    assert.match(rawText, /second inspection full result/);
    assert.match(rawText, /ACTIVE_GOAL_CANARY/);
    assert.equal(
        rawText.includes('Goal: inspect all items'),
        false,
        'transient checkpoint text is not saved as a conversation turn',
    );
    assert.ok(summaryCalls.length > 0, 'the summary model was called through its streaming path');
    assert.ok(
        summaryCalls.every((prompt) => prompt.includes('ACTIVE_GOAL_CANARY')),
        'each summary segment receives the active goal as reference context',
    );
    assert.equal(
        JSON.stringify(raw.messages).includes('first inspection full result'),
        false,
        'the compacted result is absent from the worker projection but remains recallable from storage',
    );
    assert.match(raw.continuationMessage.content.parts[0].text, /Goal: inspect all items/);
});

test('Pi and Codex select different context projections for the same stored history', async (t) => {
    const storage = new LibSQLStore({ id: randomUUID(), url: 'file::memory:' });
    t.after(() => storage.close());
    const codexSummaryPrompts = [];
    const modelGateway = gateway((modelId) =>
        streamedModel(async (prompt) => {
            if (modelId === 'summary' && JSON.stringify(prompt).includes('Strategy: codex')) {
                codexSummaryPrompts.push(JSON.stringify(prompt));
            }

            return [text('Goal: keep the latest request.')];
        }),
    );
    const threadId = 'strategy-thread';
    const resourceId = 'strategy-resource';
    const makeMemory = (strategy, keepRecentTokens = 20) =>
        new RollingMemory(storage, [modelGateway], {
            strategy,
            modelId: 'fixture/worker',
            summaryModelId: 'fixture/summary',
            budget: 2_000,
            threshold: 10_000,
            keepRecentTokens,
        });
    const seed = makeMemory('pi', 0);
    await seed.createThread({ threadId, resourceId });
    await seed.saveMessages({
        messages: [
            {
                id: 'request-1',
                threadId,
                resourceId,
                role: 'user',
                createdAt: new Date(1),
                content: { format: 2, parts: [text('First request')] },
            },
            {
                id: 'assistant-1',
                threadId,
                resourceId,
                role: 'assistant',
                createdAt: new Date(2),
                content: { format: 2, parts: [text(`Large first answer ${'old '.repeat(500)}`)] },
            },
            {
                id: 'request-2',
                threadId,
                resourceId,
                role: 'user',
                createdAt: new Date(3),
                content: { format: 2, parts: [text('Latest request')] },
            },
            {
                id: 'assistant-2',
                threadId,
                resourceId,
                role: 'assistant',
                createdAt: new Date(4),
                content: { format: 2, parts: [text('Latest answer')] },
            },
        ],
    });
    const events = [];
    const compacted = await seed.compact(threadId, resourceId, (event) => events.push(event));
    assert.equal(
        compacted,
        true,
        JSON.stringify({ events, thread: await seed.getThreadById({ threadId, resourceId }) }),
    );
    const piContext = await makeMemory('pi', 0).getContext({ threadId, resourceId });
    const codex = makeMemory('codex', 200);
    await codex.compact(threadId, resourceId);
    const codexContext = await codex.getContext({ threadId, resourceId });
    assert.equal(JSON.stringify(piContext.messages).includes('Large first answer'), false);
    assert.equal(
        JSON.stringify(piContext.messages).includes('Latest answer'),
        true,
        'Pi-style retention preserves the latest complete exchange',
    );
    assert.equal(JSON.stringify(codexContext.messages).includes('Latest request'), true);
    assert.ok(
        codexSummaryPrompts.some((prompt) => prompt.includes('Latest request')),
        'the Codex summary receives the retained user goal as reference context',
    );
    assert.equal(
        JSON.stringify(codexContext.messages).includes('Latest answer'),
        false,
        'Codex-style retention can preserve the latest user request while summarizing its old assistant response',
    );
    assert.equal(
        JSON.stringify(await codex.getThreadById({ threadId, resourceId })).includes('pi'),
        true,
        'strategy checkpoints coexist in thread metadata',
    );
});

test('Codex zero user target keeps only a necessary boundary and places its summary before the active request', async (t) => {
    const storage = new LibSQLStore({ id: randomUUID(), url: 'file::memory:' });
    t.after(() => storage.close());
    const workerPrompts = [];
    const modelGateway = gateway((modelId) =>
        streamedModel(async (prompt) => {
            if (modelId === 'summary') return [text('Historical Codex continuation summary.')];
            workerPrompts.push(JSON.stringify(prompt));

            return [text('Current Codex task completed.')];
        }),
    );
    const memory = new RollingMemory(storage, [modelGateway], {
        strategy: 'codex',
        modelId: 'fixture/worker',
        summaryModelId: 'fixture/summary',
        budget: 2_000,
        threshold: 10_000,
        keepRecentTokens: 0,
    });
    const threadId = 'codex-zero-target-thread';
    const resourceId = 'codex-zero-target-resource';
    await memory.createThread({ threadId, resourceId });
    await memory.saveMessages({
        messages: [
            {
                id: 'historical-request',
                threadId,
                resourceId,
                role: 'user',
                createdAt: new Date(1),
                content: { format: 2, parts: [text('HISTORICAL_REQUEST_CANARY')] },
            },
            {
                id: 'historical-answer',
                threadId,
                resourceId,
                role: 'assistant',
                createdAt: new Date(2),
                content: { format: 2, parts: [text('Historical answer.')] },
            },
        ],
    });
    assert.equal(await memory.compact(threadId, resourceId), true);
    const projected = await memory.getContext({ threadId, resourceId });
    assert.equal(
        JSON.stringify(projected.messages).includes('HISTORICAL_REQUEST_CANARY'),
        false,
        'zero recent-user tokens does not keep the newest historical user by accident',
    );
    assert.match(
        JSON.stringify(projected.messages),
        /Historical answer/,
        'the latest assistant result remains as a boundary without retaining its historical user prompt',
    );

    const agent = new Agent({
        id: 'codex-zero-target-worker',
        name: 'Codex zero-target worker',
        instructions: 'Continue the current request.',
        model: new ModelRouterLanguageModel('fixture/worker', [modelGateway]),
        memory,
    });
    const output = await agent.stream('ACTIVE_CODEX_GOAL_CANARY: finish the current task.', {
        memory: { thread: threadId, resource: resourceId },
        maxSteps: 2,
    });

    await output.consumeStream();
    assert.equal(workerPrompts.length, 1);
    assert.ok(
        workerPrompts[0].indexOf('Historical Codex continuation summary') <
            workerPrompts[0].indexOf('ACTIVE_CODEX_GOAL_CANARY'),
        'the history summary precedes the current request while the live input remains present',
    );

    const allUserThread = 'codex-all-user-thread';
    await memory.createThread({ threadId: allUserThread, resourceId });
    await memory.saveMessages({
        messages: [
            {
                id: 'all-user-old',
                threadId: allUserThread,
                resourceId,
                role: 'user',
                createdAt: new Date(1),
                content: { format: 2, parts: [text('ALL_USER_OLD_CANARY')] },
            },
            {
                id: 'all-user-latest',
                threadId: allUserThread,
                resourceId,
                role: 'user',
                createdAt: new Date(2),
                content: { format: 2, parts: [text('ALL_USER_LATEST_ANCHOR_CANARY')] },
            },
        ],
    });
    assert.equal(await memory.compact(allUserThread, resourceId), true);
    const allUserProjection = await memory.getContext({ threadId: allUserThread, resourceId });
    assert.equal(JSON.stringify(allUserProjection.messages).includes('ALL_USER_OLD_CANARY'), false);
    assert.match(
        JSON.stringify(allUserProjection.messages),
        /ALL_USER_LATEST_ANCHOR_CANARY/,
        'a user-only history retains one necessary boundary when no non-user anchor exists',
    );

    const pinnedThread = 'codex-pinned-thread';
    await memory.createThread({ threadId: pinnedThread, resourceId });
    await memory.saveMessages({
        messages: [
            {
                id: 'pinned-old-request',
                threadId: pinnedThread,
                resourceId,
                role: 'user',
                createdAt: new Date(1),
                content: { format: 2, parts: [text('PINNED_CASE_OLD_REQUEST')] },
            },
            {
                id: 'pinned-old-answer',
                threadId: pinnedThread,
                resourceId,
                role: 'assistant',
                createdAt: new Date(2),
                content: { format: 2, parts: [text('Pinned case answer')] },
            },
            {
                id: 'required-pinned-signal',
                threadId: pinnedThread,
                resourceId,
                role: 'signal',
                createdAt: new Date(3),
                content: { format: 2, parts: [text('CODEX_PINNED_CANARY')], metadata: { pinned: true } },
            },
        ],
    });
    assert.equal(await memory.compact(pinnedThread, resourceId), true);
    const pinnedProjection = await memory.getContext({ threadId: pinnedThread, resourceId });
    assert.match(JSON.stringify(pinnedProjection.messages), /CODEX_PINNED_CANARY/);
});

test('automatic trigger counts the checkpoint and visible tail instead of the hidden raw prefix', async (t) => {
    const storage = new LibSQLStore({ id: randomUUID(), url: 'file::memory:' });
    t.after(() => storage.close());
    let summaryCalls = 0;
    const workerPrompts = [];
    const modelGateway = gateway((modelId) =>
        streamedModel(async (prompt) => {
            if (modelId === 'summary') {
                summaryCalls += 1;

                return [text('Short historical checkpoint.')];
            }

            workerPrompts.push(JSON.stringify(prompt));

            return [text('Current task completed.')];
        }),
    );
    const memory = new RollingMemory(storage, [modelGateway], {
        strategy: 'pi',
        modelId: 'fixture/worker',
        summaryModelId: 'fixture/summary',
        budget: 4_000,
        threshold: 200,
        keepRecentTokens: 0,
    });
    const threadId = 'projected-trigger-thread';
    const resourceId = 'projected-trigger-resource';
    await memory.createThread({ threadId, resourceId });
    const storedMessage = (id, role, value, second) => ({
        id,
        threadId,
        resourceId,
        role,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, second)),
        content: { format: 2, parts: [text(value)] },
    });

    await memory.saveMessages({
        messages: [
            storedMessage('old-user', 'user', 'Old request', 0),
            storedMessage('old-assistant', 'assistant', `Large old context ${'stale '.repeat(5_000)}`, 1),
            storedMessage('tail-user', 'user', 'Retained tail request', 2),
            storedMessage('tail-assistant', 'assistant', 'Retained tail answer', 3),
        ],
    });
    assert.equal(await memory.compact(threadId, resourceId), true);
    const callsAfterInitialCompaction = summaryCalls;
    const thread = await memory.getThreadById({ threadId, resourceId });
    const committedAt = thread.metadata.htpCompactionCheckpoints.pi.updatedAt;
    await memory.saveMessages({
        messages: [
            storedMessage('middle-user', 'user', 'Small middle request', 4),
            storedMessage('middle-assistant', 'assistant', 'Small middle result', 5),
            storedMessage('latest-user', 'user', 'Small latest request', 6),
            storedMessage('latest-assistant', 'assistant', 'Small latest result', 7),
        ],
    });

    const agent = new Agent({
        id: 'projected-trigger-worker',
        name: 'Projected trigger worker',
        instructions: 'Continue the current task.',
        model: new ModelRouterLanguageModel('fixture/worker', [modelGateway]),
        memory,
    });
    const output = await agent.stream('PROJECTED_TRIGGER_CANARY: continue.', {
        memory: { thread: threadId, resource: resourceId },
        maxSteps: 2,
    });

    await output.consumeStream();
    assert.equal(workerPrompts.length, 1);
    assert.equal(
        summaryCalls,
        callsAfterInitialCompaction,
        'large hidden history does not trigger another summary when the visible projection fits',
    );
    const after = await memory.getThreadById({ threadId, resourceId });
    assert.equal(
        after.metadata.htpCompactionCheckpoints.pi.updatedAt,
        committedAt,
        'the existing checkpoint is not advanced by a raw-history-only trigger',
    );
});

test('compaction keeps the latest native state snapshot per ID and its later deltas', async (t) => {
    const storage = new LibSQLStore({ id: randomUUID(), url: 'file::memory:' });
    t.after(() => storage.close());
    const summaryGateway = gateway(() => streamedModel(async () => [text('Goal: keep current loaded state.')]));
    const memory = new RollingMemory(storage, [summaryGateway], {
        strategy: 'pi',
        modelId: 'fixture/worker',
        summaryModelId: 'fixture/summary',
        budget: 2_000,
        threshold: 10_000,
        keepRecentTokens: 0,
    });
    const threadId = 'state-retention-thread';
    const resourceId = 'state-retention-resource';
    await memory.createThread({ threadId, resourceId });
    const stateMessage = (id, mode, value, second = 0) => ({
        id,
        threadId,
        resourceId,
        role: 'signal',
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, second)),
        content: {
            format: 2,
            parts: [text(value)],
            metadata: {
                signal: {
                    id,
                    type: 'state',
                    tagName: 'state',
                    metadata: { state: { id: 'loaded-skills', mode } },
                },
            },
        },
    });

    await memory.saveMessages({
        messages: [
            {
                id: 'old-request',
                threadId,
                resourceId,
                role: 'user',
                createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 0)),
                content: { format: 2, parts: [text('Old request')] },
            },
            stateMessage('old-snapshot', 'snapshot', 'OLD_STATE_CANARY', 1),
            {
                id: 'old-answer',
                threadId,
                resourceId,
                role: 'assistant',
                createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 2)),
                content: { format: 2, parts: [text('Old answer')] },
            },
            {
                id: 'latest-request',
                threadId,
                resourceId,
                role: 'user',
                createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 3)),
                content: { format: 2, parts: [text('Latest request')] },
            },
            stateMessage('latest-snapshot', 'snapshot', 'LATEST_STATE_CANARY', 4),
            stateMessage('latest-delta', 'delta', 'LATER_STATE_DELTA_CANARY', 5),
            {
                id: 'latest-answer',
                threadId,
                resourceId,
                role: 'assistant',
                createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 6)),
                content: { format: 2, parts: [text('Latest answer')] },
            },
        ],
    });

    assert.equal(await memory.compact(threadId, resourceId), true);
    const context = await memory.getContext({ threadId, resourceId });
    const projected = JSON.stringify(context.messages);
    assert.equal(projected.includes('OLD_STATE_CANARY'), false, 'a superseded snapshot can be summarized');
    assert.match(projected, /LATEST_STATE_CANARY/);
    assert.match(projected, /LATER_STATE_DELTA_CANARY/);
});

test('summary serialization replaces nested image and file payloads but keeps literal text and raw recall', async (t) => {
    const storage = new LibSQLStore({ id: randomUUID(), url: 'file::memory:' });
    t.after(() => storage.close());
    const summaryPrompts = [];
    const modelGateway = gateway((modelId) =>
        streamedModel(async (prompt) => {
            if (modelId === 'summary') summaryPrompts.push(JSON.stringify(prompt));

            return [text('Historical attachment summary.')];
        }),
    );
    const memory = new RollingMemory(storage, [modelGateway], {
        strategy: 'pi',
        modelId: 'fixture/worker',
        summaryModelId: 'fixture/summary',
        budget: 4_000,
        threshold: 10_000,
        keepRecentTokens: 0,
    });
    const threadId = 'attachment-summary-thread';
    const resourceId = 'attachment-summary-resource';
    await memory.createThread({ threadId, resourceId });
    await memory.saveMessages({
        messages: [
            {
                id: 'attachment-request',
                threadId,
                resourceId,
                role: 'user',
                createdAt: new Date(1),
                content: { format: 2, parts: [text('Inspect the supplied attachments.')] },
            },
            {
                id: 'attachment-result',
                threadId,
                resourceId,
                role: 'assistant',
                createdAt: new Date(2),
                content: {
                    format: 2,
                    parts: [
                        {
                            type: 'tool-invocation',
                            toolInvocation: {
                                state: 'result',
                                toolCallId: 'attachment-call',
                                toolName: 'inspect',
                                args: { index: 1 },
                                result: {
                                    attachments: [
                                        {
                                            type: 'image',
                                            mimeType: 'image/png',
                                            data: 'IMAGE_ATTACHMENT_PAYLOAD_CANARY',
                                            width: 16,
                                            height: 12,
                                        },
                                        {
                                            type: 'file',
                                            mimeType: 'application/pdf',
                                            data: 'FILE_ATTACHMENT_PAYLOAD_CANARY',
                                            filename: 'requirements.pdf',
                                        },
                                    ],
                                    literalCode: 'const image = "literal code";',
                                },
                            },
                        },
                    ],
                },
            },
            {
                id: 'later-request',
                threadId,
                resourceId,
                role: 'user',
                createdAt: new Date(3),
                content: { format: 2, parts: [text('Continue the task.')] },
            },
            {
                id: 'later-answer',
                threadId,
                resourceId,
                role: 'assistant',
                createdAt: new Date(4),
                content: { format: 2, parts: [text('The latest result remains visible.')] },
            },
        ],
    });

    assert.equal(await memory.compact(threadId, resourceId), true);
    const summaryInput = summaryPrompts.join('\n');
    assert.match(summaryInput, /image\/png/);
    assert.match(summaryInput, /application\/pdf/);
    assert.match(summaryInput, /omitted from plain-text summary/);
    assert.match(summaryInput, /requirements\.pdf/);
    assert.match(summaryInput, /const image =/);
    assert.match(summaryInput, /literal code/);
    assert.equal(summaryInput.includes('IMAGE_ATTACHMENT_PAYLOAD_CANARY'), false);
    assert.equal(summaryInput.includes('FILE_ATTACHMENT_PAYLOAD_CANARY'), false);
    const raw = await memory.recall({ threadId, resourceId, perPage: 100 });
    const rawHistory = JSON.stringify(raw.messages);
    assert.match(rawHistory, /IMAGE_ATTACHMENT_PAYLOAD_CANARY/);
    assert.match(rawHistory, /FILE_ATTACHMENT_PAYLOAD_CANARY/);
});
