import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Agent } from '@mastra/core/agent';
import { getThreadOMMetadata, setThreadOMMetadata } from '@mastra/core/memory';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { CompactionMemory } from '../dist/runtime/compaction.js';
import { OllamaGateway } from '../dist/runtime/models.js';
import { SettingsStore } from '../dist/runtime/settings.js';

const { ReadableStream } = globalThis;
const instruction = 'SKILL_INSTRUCTION_CANARY';
const task = 'TASK_FACT_CANARY: the release requires a signed approval.';
const otherState = 'BROWSER_STATE_CANARY: approval page remains open.';
const snapshotMetadata = {
    type: 'state',
    tagName: 'state',
    metadata: {
        state: { id: 'htp-skills-guidance', mode: 'snapshot', threadId: 'projection-thread' },
        loadedSkills: {
            entries: [
                {
                    name: '/fixture/guide/SKILL.md',
                    aliases: ['fixture-guide'],
                    digests: [createHash('sha256').update(`${instruction}-skill`).digest('hex')],
                },
                {
                    name: '/fixture/guide/SKILL.md',
                    aliases: ['fixture-guide'],
                    path: 'reference.md',
                    digests: [createHash('sha256').update(`${instruction}-skill_read`).digest('hex')],
                },
            ],
        },
    },
};

function message(id, role, parts, signal) {
    return {
        id,
        role,
        threadId: 'projection-thread',
        resourceId: 'projection-resource',
        createdAt: new Date('2026-01-01T00:00:00Z'),
        content: { format: 2, parts, ...(signal ? { metadata: { signal: { id, ...signal } } } : {}) },
    };
}

const textMessage = (id, role, text, signal) => message(id, role, [{ type: 'text', text }], signal);
const toolMessage = (name) =>
    message(name, 'assistant', [
        {
            type: 'tool-invocation',
            toolInvocation: {
                state: 'result',
                toolCallId: `load-${name}`,
                toolName: name,
                args:
                    name === 'skill' ? { name: 'fixture-guide' } : { skillName: 'fixture-guide', path: 'reference.md' },
                result:
                    name === 'skill_search' ? 'SKILL_SEARCH_FACT: approval reference found' : `${instruction}-${name}`,
            },
            providerMetadata: {
                mastra: {
                    modelOutput:
                        name === 'skill_search'
                            ? 'SKILL_SEARCH_FACT: approval reference found'
                            : `${instruction}-${name}`,
                },
            },
        },
    ]);

function history() {
    return [
        textMessage('task', 'signal', task, { type: 'user', tagName: 'user' }),
        ...['skill', 'skill_read', 'skill_search'].map(toolMessage),
        textMessage('snapshot', 'signal', instruction, snapshotMetadata),
        textMessage('browser', 'signal', otherState, {
            ...snapshotMetadata,
            metadata: { state: { id: 'browser', mode: 'snapshot' } },
        }),
        message('check', 'assistant', [
            {
                type: 'tool-invocation',
                toolInvocation: {
                    state: 'result',
                    toolCallId: 'check-result',
                    toolName: 'execute_command',
                    args: { command: 'fixture check' },
                    result: 'VALIDATION_ERROR_CANARY: approval check failed.',
                },
            },
        ]),
    ];
}

async function fixture(t, { observerText, buffered = false, threadId = 'projection-thread' } = {}) {
    const root = await mkdtemp(join(tmpdir(), 'htp-observer-projection-'));
    const storage = new LibSQLStore({ id: 'observer-projection-fixture', url: 'file::memory:' });
    const settings = new SettingsStore(join(root, 'settings.json'));
    settings.update({ workingContextTokens: 4_000, compactionModelId: 'mock/summary' });
    const sampled = [];
    // Only the external model is fake. Native prompt formatting, Memory,
    // observation hooks, persistence and automatic threshold handling are real.
    const gateway = {
        id: 'mock',
        name: 'Observer fixture',
        handlesModel: (id) => id.startsWith('mock/'),
        async getApiKey() {
            return 'fixture';
        },
        async fetchProviders() {
            return {};
        },
        buildUrl() {
            return undefined;
        },
        resolveLanguageModel({ modelId }) {
            const text =
                observerText ??
                '<observations>\nDate: Jan 1, 2026\n* 🔴 (00:00) Release approval remains required.\n</observations>';

            return {
                specificationVersion: 'v2',
                provider: 'mock',
                modelId,
                supportedUrls: {},
                async doGenerate({ prompt }) {
                    sampled.push({ modelId, prompt });

                    return {
                        content: [{ type: 'text', text: 'Approval remains outstanding.' }],
                        finishReason: 'stop',
                        usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
                        warnings: [],
                    };
                },
                async doStream({ prompt }) {
                    sampled.push({ modelId, prompt });

                    return {
                        stream: new ReadableStream({
                            start(stream) {
                                stream.enqueue({ type: 'stream-start', warnings: [] });
                                stream.enqueue({ type: 'text-start', id: 'text' });
                                stream.enqueue({ type: 'text-delta', id: 'text', delta: text });
                                stream.enqueue({ type: 'text-end', id: 'text' });
                                stream.enqueue({
                                    type: 'finish',
                                    finishReason: 'stop',
                                    usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
                                });
                                stream.close();
                            },
                        }),
                    };
                },
            };
        },
    };
    const memory = new CompactionMemory(storage, settings, new OllamaGateway(), [gateway]);
    const configured = await memory.forModel('mock/main');
    const config = configured.getMergedThreadConfig();
    const projections = [];
    // Evaluation only: keep production buffering disabled while exercising the
    // installed async strategy with the same routing, hooks and instructions.
    const native = buffered
        ? new Memory({
              storage,
              options: {
                  ...config,
                  observationalMemory: {
                      ...config.observationalMemory,
                      hooks: {
                          ...config.observationalMemory.hooks,
                          beforeObservation: async (input) => {
                              const result = await config.observationalMemory.hooks.beforeObservation(input);
                              projections.push({
                                  threadId: input.threadId,
                                  resourceId: input.resourceId,
                                  before: input.messages.map((message) => [message.id, message.role]),
                                  after: result?.messages.map((message) => message.id),
                              });

                              return result;
                          },
                      },
                      observation: { ...config.observationalMemory.observation, bufferTokens: 0.2 },
                  },
              },
          })
        : configured;

    await native.createThread({ threadId, resourceId: 'projection-resource' });
    t.after(async () => {
        try {
            await native.settled();
            await storage.close();
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
    const select = (id = 'snapshot') =>
        native.updateThreadMetadata({
            threadId,
            resourceId: 'projection-resource',
            update: (thread) => ({
                ...thread.metadata,
                mastra: {
                    ...thread.metadata?.mastra,
                    stateSignals: { 'htp-skills-guidance': { currentMode: 'snapshot', lastSnapshotSignalId: id } },
                },
            }),
        });

    return { memory, native, sampled, storage, gateway, select, projections };
}

test('buffered native observation applies skill projection and preserves existing continuation hints', async (t) => {
    const threadId = 'buffered-projection';
    const { native, sampled, select, projections } = await fixture(t, { buffered: true, threadId });
    await native.saveMessages({
        messages: [
            ...history(),
            textMessage('source-details', 'assistant', 'Relevant source evidence. '.repeat(100)),
        ].map((message, index) => ({ ...message, threadId, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)) })),
    });
    await select();
    const continuation = { currentTask: 'CONTINUATION_TASK_CANARY', suggestedResponse: 'CONTINUATION_NEXT_CANARY' };
    await native.updateThreadMetadata({
        threadId,
        resourceId: 'projection-resource',
        update: (thread) => setThreadOMMetadata(thread.metadata, continuation),
    });
    const engine = await native.omEngine;
    const result = await engine.buffer({ threadId, resourceId: 'projection-resource' });
    assert.equal(result.buffered, true);
    assert.equal(projections.length, 1, 'the native async cycle traversed the production projection hook');
    const prompt = JSON.stringify(sampled.map((call) => call.prompt));
    assert.ok(prompt.includes(task), JSON.stringify(projections));
    assert.ok(prompt.includes('VALIDATION_ERROR_CANARY'));
    assert.equal(prompt.includes(instruction), false, 'async observation uses the same proof-backed projection');
    const metadata = getThreadOMMetadata((await native.getThreadById({ threadId })).metadata);
    for (const [key, value] of Object.entries(continuation)) assert.equal(metadata[key], value);
    const activation = await engine.activate({ threadId, resourceId: 'projection-resource' });
    assert.equal(activation.activated, true);
    const after = await native.getContext({ threadId, resourceId: 'projection-resource' });
    assert.equal(after.hasObservations, true);
    assert.match(after.omRecord.activeObservations, /Release approval remains required/);
    const recalled = await native
        .listTools()
        .recall.execute(
            { mode: 'messages', cursor: 'check', partIndex: 0 },
            { memory: native, agent: { threadId, resourceId: 'projection-resource' } },
        );

    assert.ok(JSON.stringify(recalled).includes('VALIDATION_ERROR_CANARY'), JSON.stringify(recalled));
});

test('a buffered skill-snapshot-only cycle skips inference without clearing continuation hints', async (t) => {
    const threadId = 'buffered-snapshot-only';
    const { native, sampled, select, projections } = await fixture(t, { buffered: true, threadId });
    await native.saveMessages({
        messages: [{ ...textMessage('snapshot', 'signal', instruction.repeat(2048), snapshotMetadata), threadId }],
    });
    await select();
    const continuation = { currentTask: 'SNAPSHOT_TASK_CANARY', suggestedResponse: 'SNAPSHOT_NEXT_CANARY' };
    await native.updateThreadMetadata({
        threadId,
        resourceId: 'projection-resource',
        update: (thread) => setThreadOMMetadata(thread.metadata, continuation),
    });
    const result = await (await native.omEngine).buffer({ threadId, resourceId: 'projection-resource' });
    assert.equal(
        result.record.bufferedObservationChunks?.length ?? 0,
        0,
        'an empty projection creates no observation chunk',
    );
    assert.equal(projections.length, 1, 'the snapshot reached projection instead of an earlier token-count shortcut');
    assert.equal(sampled.length, 0);
    const metadata = getThreadOMMetadata((await native.getThreadById({ threadId })).metadata);
    for (const [key, value] of Object.entries(continuation)) assert.equal(metadata[key], value);
});

test('manual native observation omits redundant skill bodies and preserves facts and history', async (t) => {
    const { memory, native, sampled, storage, select } = await fixture(t);
    await native.saveMessages({ messages: history() });
    await select();
    const store = await storage.getStore('memory');
    const before = await store.listMessages({ threadId: 'projection-thread', perPage: false });
    const events = [];
    assert.equal(
        await memory.compact('projection-thread', 'projection-resource', 'mock/main', (event) => events.push(event)),
        true,
    );
    const prompt = JSON.stringify(sampled.find((call) => call.modelId === 'summary')?.prompt);
    assert.ok(prompt.includes(task));
    assert.ok(prompt.includes(otherState));
    assert.ok(prompt.includes('VALIDATION_ERROR_CANARY'));
    assert.ok(prompt.includes('SKILL_SEARCH_FACT'), 'unretained search evidence remains observable');
    assert.equal(prompt.includes(instruction), false);
    assert.ok(prompt.includes('fixture-guide'), 'retain skill-call identity without its instruction body');
    const after = await store.listMessages({ threadId: 'projection-thread', perPage: false });
    assert.deepEqual(
        after.messages.map((message) => ({
            ...message,
            content: {
                ...message.content,
                // Native observation appends its audit markers to history.
                // Original text, tool results and signal metadata must remain exact.
                parts: message.content.parts.filter((part) => !part.type.startsWith('data-om-')),
            },
        })),
        before.messages,
    );
    assert.ok(
        events.some((event) => event.type === 'om_observation_end'),
        'manual telemetry still completes',
    );
});

test('a native cycle containing only a skill snapshot skips the external Observer', async (t) => {
    const { native, sampled, storage, select } = await fixture(t);
    await native.saveMessages({ messages: [textMessage('snapshot', 'signal', instruction, snapshotMetadata)] });
    await select();
    const continuation = {
        currentTask: 'Obtain signed approval',
        suggestedResponse: 'Ask for approval',
        threadTitle: 'Approval review',
    };

    await native.updateThreadMetadata({
        threadId: 'projection-thread',
        resourceId: 'projection-resource',
        update: (thread) => setThreadOMMetadata(thread.metadata, continuation),
    });
    const engine = await native.omEngine;

    for (let cycle = 0; cycle < 2; cycle++) {
        await engine.observe({ threadId: 'projection-thread', resourceId: 'projection-resource', force: true });
        const saved = await native.getThreadById({ threadId: 'projection-thread' });
        const metadata = getThreadOMMetadata(saved.metadata);
        for (const [key, value] of Object.entries(continuation)) assert.equal(metadata[key], value, key);
    }

    await native.settled();
    assert.equal(sampled.length, 0, 'a snapshot-only cycle needs no external model call');
    const context = await native.getContext({ threadId: 'projection-thread', resourceId: 'projection-resource' });
    assert.ok(context.omRecord.observedMessageIds.includes('snapshot'), 'the empty cycle still consumes its messages');
    const store = await storage.getStore('memory');
    assert.ok(
        JSON.stringify(await store.listMessages({ threadId: 'projection-thread', perPage: false })).includes(
            instruction,
        ),
    );
});

test('ordinary observation can still replace continuation hints after the compatibility patch', async (t) => {
    const { memory, native } = await fixture(t, {
        observerText:
            '<observations>\nDate: Jan 1, 2026\n* 🔴 New approval task.\n</observations>\n<current-task>Obtain the revised approval</current-task>\n<suggested-response>Ask about the revision</suggested-response>',
    });

    await native.updateThreadMetadata({
        threadId: 'projection-thread',
        resourceId: 'projection-resource',
        update: (thread) =>
            setThreadOMMetadata(thread.metadata, {
                currentTask: 'Old task',
                suggestedResponse: 'Old response',
                threadTitle: 'Existing title',
            }),
    });
    await native.saveMessages({ messages: [textMessage('new-task', 'user', 'The approval requirements changed.')] });
    await memory.compact('projection-thread', 'projection-resource', 'mock/main');
    const saved = await native.getThreadById({ threadId: 'projection-thread' });
    const metadata = getThreadOMMetadata(saved.metadata);
    assert.equal(metadata.currentTask, 'Obtain the revised approval');
    assert.equal(metadata.suggestedResponse, 'Ask about the revision');
    assert.equal(metadata.threadTitle, 'Existing title', 'an omitted title is carried forward');
});

test('automatic synchronous observation projects skill instructions before the first worker request', async (t) => {
    const { native, sampled, storage, gateway, select } = await fixture(t);
    await native.saveMessages({ messages: history() });
    await select();
    const agent = new Agent({
        id: 'sync-projection',
        name: 'Sync projection',
        instructions: 'Help with approvals.',
        model: gateway.resolveLanguageModel({ modelId: 'main' }),
        memory: native,
        inputProcessors: [
            {
                id: 'htp-skills-guidance',
                computeStateSignal: () => ({
                    cacheKey: 'fixture',
                    contents: instruction,
                    metadata: { loadedSkills: snapshotMetadata.metadata.loadedSkills },
                }),
            },
        ],
    });

    // A single large message exceeds the configured native blocking threshold.
    await agent.generate(`${task} ${'Approval review and audit evidence must remain available. '.repeat(600)}`, {
        memory: { thread: 'projection-thread', resource: 'projection-resource' },
    });
    assert.equal(sampled[0].modelId, 'summary', 'the synchronous observation precedes worker inference');
    const summaries = sampled.filter((call) => call.modelId === 'summary');
    assert.ok(summaries.length > 0);

    for (const call of summaries) {
        assert.equal(JSON.stringify(call.prompt).includes(instruction), false);
        assert.ok(JSON.stringify(call.prompt).includes(task));
    }

    const worker = JSON.stringify(sampled.find((call) => call.modelId === 'main')?.prompt);
    assert.ok(worker.includes(instruction), 'native skill state remains available to the worker after observation');
    const store = await storage.getStore('memory');
    assert.ok(
        JSON.stringify(await store.listMessages({ threadId: 'projection-thread', perPage: false })).includes(
            instruction,
        ),
    );
});

for (const selection of ['empty', 'evicted', 'unknown']) {
    test(`manual observation preserves reads outside the ${selection} durable selection`, async (t) => {
        const { memory, native, sampled, select } = await fixture(t);
        const current = structuredClone(snapshotMetadata);
        current.metadata.loadedSkills.entries =
            selection === 'evicted'
                ? [{ name: '/other/SKILL.md', digests: [createHash('sha256').update('OTHER_CONTENT').digest('hex')] }]
                : [];
        await native.saveMessages({
            messages: [...history(), textMessage('current', 'signal', 'CURRENT_SELECTION', current)],
        });
        if (selection !== 'unknown') await select('current');
        await memory.compact('projection-thread', 'projection-resource', 'mock/main');
        const prompt = JSON.stringify(sampled.find((call) => call.modelId === 'summary')?.prompt);
        assert.ok(prompt.includes(`${instruction}-skill`), 'superseded snapshot cannot authorize removing a read');
        assert.ok(prompt.includes(task));
    });
}
