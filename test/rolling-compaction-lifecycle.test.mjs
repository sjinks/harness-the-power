import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Agent, MessageList } from '@mastra/core/agent';
import { ModelRouterLanguageModel } from '@mastra/core/llm';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { RollingMemory } from '../dist/runtime/rolling-compaction.js';
import { CompactionMemory } from '../dist/runtime/compaction.js';
import { OllamaGateway } from '../dist/runtime/models.js';
import { SettingsStore } from '../dist/runtime/settings.js';

const { ReadableStream, Response } = globalThis;

async function fixture(t) {
    const storage = new LibSQLStore({ id: randomUUID(), url: 'file::memory:' });
    await storage.init();
    t.after(() => storage.close());
    const state = { text: 'Checkpoint: release requires signed approval.', reason: 'stop', calls: [], failure: false };
    const apiKey = randomUUID();
    // Only the external provider is synthetic. Streaming, memory projection,
    // checkpoint persistence and failure propagation use the installed SDK.
    const gateway = {
        id: 'fixture',
        name: 'Checkpoint lifecycle fixture',
        handlesModel: (id) => id.startsWith('fixture/'),
        getApiKey: async () => apiKey,
        fetchProviders: async () => ({}),
        buildUrl: () => undefined,
        resolveLanguageModel({ modelId }) {
            return {
                specificationVersion: 'v2',
                provider: 'fixture',
                modelId,
                supportedUrls: {},
                async doGenerate() {
                    throw new Error('The compactor must support streaming-only gateways');
                },
                async doStream(options) {
                    state.calls.push({ modelId, prompt: options.prompt });
                    if (modelId === 'summary' && state.failure) throw new Error('Synthetic summary outage');
                    if (modelId === 'summary') await state.onSummary?.();
                    const content = modelId === 'summary' ? state.text : 'Worker completed.';

                    return {
                        stream: new ReadableStream({
                            start(controller) {
                                controller.enqueue({ type: 'stream-start', warnings: [] });
                                controller.enqueue({ type: 'text-start', id: 'text' });
                                controller.enqueue({ type: 'text-delta', id: 'text', delta: content });
                                controller.enqueue({ type: 'text-end', id: 'text' });
                                controller.enqueue({
                                    type: 'finish',
                                    finishReason: modelId === 'summary' ? state.reason : 'stop',
                                    usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
                                });
                                controller.close();
                            },
                        }),
                    };
                },
            };
        },
    };
    const config = {
        strategy: 'pi',
        modelId: 'fixture/worker',
        summaryModelId: 'fixture/summary',
        budget: 12_000,
        threshold: 300,
        keepRecentTokens: 20,
    };
    const memory = new RollingMemory(storage, [gateway], config);
    const threadId = randomUUID();
    const resourceId = randomUUID();
    await memory.createThread({ threadId, resourceId, metadata: { fixtureNote: 'preserve unrelated metadata' } });
    const message = (id, role, text, offset) => ({
        id,
        threadId,
        resourceId,
        role,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, offset)),
        content: { format: 2, parts: [{ type: 'text', text }] },
    });
    const originals = [
        message('old-user', 'user', 'Exact setup: TEST_RUNNER=prepared. Preserve signed approval. '.repeat(40), 1),
        message('old-answer', 'assistant', 'Inspected code, no production change yet. '.repeat(40), 2),
        message('middle-user', 'user', 'Validate the existing regression before changing behavior. '.repeat(40), 3),
        message(
            'middle-answer',
            'assistant',
            'The prior validation passed; the host-specific cause is unproven. '.repeat(40),
            4,
        ),
        message('recent-user', 'user', 'Continue the release check.', 5),
        message('recent-answer', 'assistant', 'Approval remains outstanding.', 6),
    ];

    await memory.saveMessages({ messages: originals });

    return { storage, state, gateway, config, memory, threadId, resourceId, originals, message };
}

test('rolling persistence explicitly rejects a missing native history processor', async (t) => {
    const f = await fixture(t);
    // Simulate a missing SDK dependency, retaining a real live MessageList so
    // the assertion covers the processor's observable failure boundary.
    t.mock.method(Memory.prototype, 'getInputProcessors', async () => []);
    const [projection] = await f.memory.getInputProcessors();
    const messageList = new MessageList({ threadId: f.threadId, resourceId: f.resourceId });
    messageList.add([f.message('sealed-response', 'assistant', 'Completed tool output.', 8)], 'response');
    await assert.rejects(
        projection.processInputStep({ messageList, stepNumber: 1 }),
        /requires the message-history persistence processor/,
    );
    assert(messageList.get.response.db().some((m) => m.id === 'sealed-response'));
});

test('rolling checkpoints survive reload and switching modes without replacing unrelated metadata or the transcript', async (t) => {
    const f = await fixture(t);
    assert.equal(await f.memory.compact(f.threadId, f.resourceId), true);
    const reloaded = new RollingMemory(f.storage, [f.gateway], f.config);
    const pi = await reloaded.getContext({ threadId: f.threadId, resourceId: f.resourceId });
    assert.equal(pi.hasObservations, true);
    assert.match(JSON.stringify(pi.continuationMessage), /release requires signed approval/);
    assert(pi.messages.some((m) => m.id === 'recent-user'));
    assert(!pi.messages.some((m) => m.id === 'old-answer'));
    const stored = await reloaded.getPersistedMessages(
        f.threadId,
        f.originals.map((m) => m.id),
    );

    assert.deepEqual(
        stored.map((m) => [m.id, m.content]),
        f.originals.map((m) => [m.id, m.content]),
    );

    f.state.text = 'Codex checkpoint: keep the most recent user request verbatim.';
    const codex = new RollingMemory(f.storage, [f.gateway], { ...f.config, strategy: 'codex' });
    assert.equal(await codex.compact(f.threadId, f.resourceId), true);
    assert.match(
        JSON.stringify(
            (await codex.getContext({ threadId: f.threadId, resourceId: f.resourceId })).continuationMessage,
        ),
        /Codex checkpoint/,
    );
    assert.match(
        JSON.stringify(
            (await reloaded.getContext({ threadId: f.threadId, resourceId: f.resourceId })).continuationMessage,
        ),
        /release requires signed approval/,
    );
    assert.equal(
        (await reloaded.getThreadById({ threadId: f.threadId, resourceId: f.resourceId })).metadata.fixtureNote,
        'preserve unrelated metadata',
    );
});

for (const outcome of ['outage', 'empty', 'length', 'tool-calls']) {
    test(`${outcome} summary cannot replace an existing committed checkpoint`, async (t) => {
        const f = await fixture(t);
        assert.equal(await f.memory.compact(f.threadId, f.resourceId), true);
        await f.memory.saveMessages({
            messages: [
                f.message('next-user', 'user', 'Continue with exact test instructions. '.repeat(40), 7),
                f.message('next-answer', 'assistant', 'A new completed inspection result. '.repeat(40), 8),
                f.message('last-user', 'user', 'Recheck the current state.', 9),
            ],
        });
        const before = await f.memory.getThreadById({ threadId: f.threadId, resourceId: f.resourceId });
        const context = await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId });
        if (outcome === 'outage') f.state.failure = true;
        if (outcome === 'empty') f.state.text = '   ';
        if (outcome === 'length') f.state.reason = 'length';
        if (outcome === 'tool-calls') f.state.reason = 'tool-calls';
        const events = [];
        const diagnostics = [];
        f.memory.__setLogger({ debug() {}, info() {}, error() {}, warn: (...args) => diagnostics.push(args) });
        const callsBefore = f.state.calls.filter((call) => call.modelId === 'summary').length;
        assert.equal(await f.memory.compact(f.threadId, f.resourceId, (event) => events.push(event)), false);
        assert(f.state.calls.filter((call) => call.modelId === 'summary').length > callsBefore);
        assert.deepEqual(
            (await f.memory.getThreadById({ threadId: f.threadId, resourceId: f.resourceId })).metadata,
            before.metadata,
        );
        assert.deepEqual(await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId }), context);
        assert(events.some((event) => event.type === 'om_observation_failed'));
        assert(!events.some((event) => event.type === 'om_observation_end'));
        assert.equal(diagnostics.length, 1, 'a rejected summary has one actionable diagnostic');
        assert.equal(diagnostics[0][1].strategy, 'pi');
        assert.equal(diagnostics[0][1].threadId, f.threadId);
        assert(diagnostics[0][1].error instanceof Error);
    });
}

test('cancellation during summary sampling leaves raw history and checkpoint state intact', async (t) => {
    const f = await fixture(t);
    const before = await f.memory.getThreadById({ threadId: f.threadId, resourceId: f.resourceId });
    const abort = new AbortController();
    f.state.onSummary = () => abort.abort();
    const events = [];
    const diagnostics = [];
    f.memory.__setLogger({
        warn: (...args) => diagnostics.push(['warn', ...args]),
        debug: (...args) => diagnostics.push(['debug', ...args]),
        info() {},
        error() {},
    });

    try {
        await f.memory.compact(f.threadId, f.resourceId, (event) => events.push(event), { signal: abort.signal });
    } catch {
        assert.equal(abort.signal.aborted, true);
    }

    assert(
        f.state.calls.some((call) => call.modelId === 'summary'),
        'abort happens inside real model sampling',
    );
    assert.deepEqual(
        (await f.memory.getThreadById({ threadId: f.threadId, resourceId: f.resourceId })).metadata,
        before.metadata,
    );
    assert.deepEqual(
        (
            await f.memory.getPersistedMessages(
                f.threadId,
                f.originals.map((m) => m.id),
            )
        ).map((m) => [m.id, m.content]),
        f.originals.map((m) => [m.id, m.content]),
    );
    assert(!events.some((event) => event.type === 'om_observation_end'));
    assert.equal(
        events.find((event) => event.type === 'om_observation_failed')?.error,
        'Conversation compaction was cancelled.',
    );
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0][0], 'debug', 'user cancellation is not logged as a provider failure');
});

test('editing covered history invalidates the checkpoint instead of hiding the correction', async (t) => {
    const f = await fixture(t);
    assert.equal(await f.memory.compact(f.threadId, f.resourceId), true);
    await f.memory.saveMessages({
        messages: [
            {
                ...f.originals[0],
                content: { format: 2, parts: [{ type: 'text', text: 'CORRECTION: use a different test runner.' }] },
            },
        ],
    });
    const context = await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId });
    assert.equal(context.continuationMessage, undefined);
    assert.match(JSON.stringify(context.messages), /CORRECTION: use a different test runner/);
    assert(context.messages.some((m) => m.id === 'old-answer'));
});

test('a source correction during sampling prevents committing a stale candidate', async (t) => {
    const f = await fixture(t);

    f.state.onSummary = async () => {
        await f.memory.saveMessages({
            messages: [
                {
                    ...f.originals[0],
                    content: {
                        format: 2,
                        parts: [{ type: 'text', text: 'CONCURRENT_CORRECTION: use the newly supplied runner.' }],
                    },
                },
            ],
        });
    };

    const events = [];
    assert.equal(await f.memory.compact(f.threadId, f.resourceId, (event) => events.push(event)), false);
    assert(f.state.calls.some((call) => call.modelId === 'summary'));
    const context = await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId });
    assert.equal(context.continuationMessage, undefined);
    assert.match(JSON.stringify(context.messages), /CONCURRENT_CORRECTION/);
    assert(events.some((event) => event.type === 'om_observation_failed'));
    assert(!events.some((event) => event.type === 'om_observation_end'));
});

test('per-call read-only mode may read a checkpoint but cannot compact or persist a new turn', async (t) => {
    const f = await fixture(t);
    assert.equal(await f.memory.compact(f.threadId, f.resourceId), true);
    const before = await f.memory.getThreadById({ threadId: f.threadId, resourceId: f.resourceId });
    f.state.calls.length = 0;
    const agent = new Agent({
        id: randomUUID(),
        name: 'Read-only fixture',
        instructions: 'Reply briefly.',
        model: new ModelRouterLanguageModel('fixture/worker', [f.gateway]),
        memory: f.memory,
    });
    const response = await agent.stream('Do not store this new request.', {
        memory: { thread: f.threadId, resource: f.resourceId, options: { readOnly: true } },
        maxSteps: 1,
    });

    assert.equal(await response.text, 'Worker completed.');
    assert(f.state.calls.some((call) => call.modelId === 'worker'));
    assert(!f.state.calls.some((call) => call.modelId === 'summary'));
    const after = await f.memory.getThreadById({ threadId: f.threadId, resourceId: f.resourceId });
    assert.deepEqual(after.metadata, before.metadata);
    const stored = await (
        await f.storage.getStore('memory')
    ).listMessages({ threadId: f.threadId, resourceId: f.resourceId, perPage: false });

    assert.equal(JSON.stringify(stored.messages).includes('Do not store this new request.'), false);
    assert.equal(JSON.stringify(stored.messages).includes('Worker completed.'), false);
});

test('rolling history loads more than the default ten messages without silently disabling persistence', async (t) => {
    const f = await fixture(t);
    const extra = Array.from({ length: 16 }, (_, index) =>
        f.message(`history-${index}`, index % 2 ? 'assistant' : 'user', `HISTORY_SENTINEL_${index}`, 10 + index),
    );

    await f.memory.saveMessages({ messages: extra });
    const memory = new RollingMemory(f.storage, [f.gateway], { ...f.config, threshold: 11_000 });
    const agent = new Agent({
        id: randomUUID(),
        name: 'Full history fixture',
        instructions: 'Reply briefly.',
        model: new ModelRouterLanguageModel('fixture/worker', [f.gateway]),
        memory,
    });
    const response = await agent.stream('LATEST_HISTORY_REQUEST', {
        memory: { thread: f.threadId, resource: f.resourceId },
        maxSteps: 1,
    });

    assert.equal(await response.text, 'Worker completed.');
    const prompt = JSON.stringify(f.state.calls.findLast((call) => call.modelId === 'worker').prompt);
    assert.match(prompt, /Exact setup: TEST_RUNNER=prepared/);
    assert.match(prompt, /HISTORY_SENTINEL_15/);
    const stored = await (
        await f.storage.getStore('memory')
    ).listMessages({ threadId: f.threadId, resourceId: f.resourceId, perPage: false });

    assert.match(JSON.stringify(stored.messages), /LATEST_HISTORY_REQUEST/);
    assert.match(JSON.stringify(stored.messages), /Worker completed/);
});

test('manual compaction reports model failure distinctly from no eligible history', async (t) => {
    const f = await fixture(t);
    const root = await mkdtemp(join(tmpdir(), 'htp-compaction-dispatch-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    t.mock.method(globalThis, 'fetch', async (url) => {
        assert.equal(String(url), 'https://models.dev/api.json');

        return Response.json({
            fixture: { models: { worker: { limit: { context: 32_768 } }, summary: { limit: { context: 32_768 } } } },
        });
    });
    const settings = new SettingsStore(join(root, 'settings.json'));
    settings.update({ compactionStrategy: 'pi', compactionModelId: 'fixture/summary', compactionKeepRecentTokens: 0 });
    const manager = new CompactionMemory(f.storage, settings, new OllamaGateway(), [f.gateway]);
    f.state.failure = true;
    const events = [];
    await assert.rejects(
        manager.compact(f.threadId, f.resourceId, 'fixture/worker', (event) => events.push(event)),
        { status: 502 },
    );
    assert(events.some((event) => event.type === 'om_observation_failed'));
    assert.equal(
        (await f.memory.getThreadById({ threadId: f.threadId, resourceId: f.resourceId })).metadata.fixtureNote,
        'preserve unrelated metadata',
    );
});

test('checkpoint write failure closes progress and preserves the previously committed checkpoint', async (t) => {
    const f = await fixture(t);
    assert.equal(await f.memory.compact(f.threadId, f.resourceId), true);
    await f.memory.saveMessages({
        messages: [
            f.message('write-user', 'user', 'New evidence to summarize. '.repeat(50), 7),
            f.message('write-answer', 'assistant', 'Completed inspection. '.repeat(50), 8),
            f.message('write-latest', 'user', 'Keep checking signed approval.', 9),
        ],
    });
    const before = await f.memory.getThreadById({ threadId: f.threadId, resourceId: f.resourceId });
    const rawBefore = await (
        await f.storage.getStore('memory')
    ).listMessages({ threadId: f.threadId, resourceId: f.resourceId, perPage: false });

    // The real SDK handles reads, sampling and metadata construction. Only the
    // failed persistence acknowledgement is injected at its public boundary.
    t.mock.method(f.memory, 'updateThreadMetadata', async () => {
        throw new Error('Synthetic persistence outage');
    });
    const events = [];
    assert.equal(await f.memory.compact(f.threadId, f.resourceId, (event) => events.push(event)), false);
    assert.deepEqual(
        events.map((event) => event.type),
        ['om_observation_start', 'om_observation_failed'],
    );
    assert.equal(events[0].cycleId, events[1].cycleId);
    assert.deepEqual(
        (await f.memory.getThreadById({ threadId: f.threadId, resourceId: f.resourceId })).metadata,
        before.metadata,
    );
    const rawAfter = await (
        await f.storage.getStore('memory')
    ).listMessages({ threadId: f.threadId, resourceId: f.resourceId, perPage: false });

    assert.deepEqual(rawAfter.messages, rawBefore.messages);
});

for (const strategy of ['pi', 'codex']) {
    test(`${strategy} keeps an unchanged checkpoint before earlier live requests on subsequent turns`, async (t) => {
        const f = await fixture(t);
        const memory = new RollingMemory(f.storage, [f.gateway], { ...f.config, strategy, threshold: 11_000 });
        assert.equal(await memory.compact(f.threadId, f.resourceId), true);
        const summaryCalls = f.state.calls.filter((call) => call.modelId === 'summary').length;
        const agent = new Agent({
            id: randomUUID(),
            name: 'Stable checkpoint placement fixture',
            instructions: 'Reply briefly.',
            model: new ModelRouterLanguageModel('fixture/worker', [f.gateway]),
            memory,
        });

        for (const request of ['FIRST_LIVE_PREFIX_CANARY', 'SECOND_LIVE_PREFIX_CANARY']) {
            const output = await agent.stream(request, {
                memory: { thread: f.threadId, resource: f.resourceId },
                maxSteps: 1,
            });

            await output.consumeStream();
        }

        assert.equal(f.state.calls.filter((call) => call.modelId === 'summary').length, summaryCalls);
        const prompts = f.state.calls
            .filter((call) => call.modelId === 'worker')
            .map((call) => JSON.stringify(call.prompt));

        assert.equal(prompts.length, 2);

        for (const prompt of prompts) {
            assert.match(prompt, /FIRST_LIVE_PREFIX_CANARY/);
            const checkpointIndex = prompt.indexOf(f.state.text);
            assert(checkpointIndex >= 0, 'the same committed checkpoint remains in each model request');
            assert(
                checkpointIndex < prompt.indexOf('FIRST_LIVE_PREFIX_CANARY'),
                'unchanged historical context must not move across a previously sent request and break the prompt prefix',
            );
        }

        assert.match(prompts[1], /SECOND_LIVE_PREFIX_CANARY/);
    });
}
