import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Agent } from '@mastra/core/agent';
import { LibSQLStore } from '@mastra/libsql';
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
                    digests: ['skill', 'skill_read'].map((name) =>
                        createHash('sha256').update(`${instruction}-${name}`).digest('hex'),
                    ),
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

async function fixture(t) {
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
    const native = await memory.forModel('mock/main');
    await native.createThread({ threadId: 'projection-thread', resourceId: 'projection-resource' });
    t.after(async () => {
        try {
            await native.settled();
            await storage.close();
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
    return { memory, native, sampled, storage, gateway };
}

test('manual native observation omits redundant skill bodies and preserves facts and history', async (t) => {
    const { memory, native, sampled, storage } = await fixture(t);
    await native.saveMessages({ messages: history() });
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
    const { native, sampled, storage } = await fixture(t);
    await native.saveMessages({ messages: [textMessage('snapshot', 'signal', instruction, snapshotMetadata)] });
    const engine = await native.omEngine;
    await engine.observe({ threadId: 'projection-thread', resourceId: 'projection-resource', force: true });
    await engine.observe({ threadId: 'projection-thread', resourceId: 'projection-resource', force: true });
    await native.settled();
    assert.equal(sampled.length, 0, 'a snapshot-only cycle needs no external model call');
    const store = await storage.getStore('memory');
    assert.ok(
        JSON.stringify(await store.listMessages({ threadId: 'projection-thread', perPage: false })).includes(
            instruction,
        ),
    );
});

test('automatic synchronous observation projects skill instructions before the first worker request', async (t) => {
    const { native, sampled, storage, gateway } = await fixture(t);
    await native.saveMessages({ messages: history() });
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
