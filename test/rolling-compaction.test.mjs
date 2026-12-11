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
