import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { LibSQLStore } from '@mastra/libsql';
import { CompactionMemory } from '../dist/runtime/compaction.js';
import { GoalProgress, GoalProgressProcessor } from '../dist/runtime/goal-progress.js';
import { OllamaGateway } from '../dist/runtime/models.js';
import { ModelCapabilitiesStore } from '../dist/runtime/model-capabilities.js';
import { SettingsStore } from '../dist/runtime/settings.js';
import { startRuntime as startInProcessRuntime } from '../dist/runtime/runtime.js';
import { observe, startRuntime } from './helpers/runtime.mjs';

const { ReadableStream, Response } = globalThis;

async function fixture(context) {
    const directory = await mkdtemp(join(tmpdir(), 'htp-compaction-'));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const settingsFile = join(directory, 'settings.json');
    const settings = new SettingsStore(settingsFile);
    const storage = new LibSQLStore({ id: 'compaction-test', url: 'file::memory:' });

    return { settings, settingsFile, storage };
}

test('compaction uses provider-specific limits, the configured fallback and Ollama’s allocation', async (context) => {
    const { settings, storage } = await fixture(context);
    settings.update({ compactionContextTokens: 8_000, compactionThresholdPercent: 50 });
    context.mock.method(globalThis, 'fetch', async (url) => {
        if (url === 'http://ollama.test/api/ps') {
            return Response.json({
                models: [
                    { model: 'fixture:latest', context_length: 4_096 },
                    { model: 'large:latest', context_length: 32_000 },
                ],
            });
        }

        assert.equal(url, 'https://models.dev/api.json');

        return Response.json({
            first: { models: { fixture: { limit: { context: 16_000, input: 10_000, output: 4_000 } } } },
            second: { models: { fixture: { limit: { context: 16_000, input: 12_000, output: 4_000 } } } },
        });
    });
    const memory = new CompactionMemory(storage, settings, new OllamaGateway('http://ollama.test'), []);
    const threshold = async (id) =>
        (await memory.forModel(id)).getMergedThreadConfig().observationalMemory.observation.messageTokens;

    assert.equal(await threshold('first/fixture'), 3_400);
    assert.equal(await threshold('second/fixture'), 4_080);
    assert.equal(await threshold('private/fixture'), 2_040);
    assert.equal(await threshold('ollama/fixture:latest'), 1_044);
    assert.equal(await threshold('ollama/large:latest'), 2_040, 'the conservative compaction fallback is unchanged');
    const threadId = 'context-limits';
    const resourceId = 'context-resource';
    await (await memory.forModel('first/fixture')).createThread({ threadId, resourceId });

    for (const [id, contextWindowTokens, limitSource] of [
        ['first/fixture', 16_000, 'catalog'],
        ['private/fixture', 8_000, 'fallback'],
        ['ollama/fixture:latest', 4_096, 'ollama'],
        ['ollama/large:latest', 32_000, 'ollama'],
    ]) {
        const usage = await memory.contextWindow(threadId, resourceId, id);
        assert.equal(usage.contextWindowTokens, contextWindowTokens);
        assert.equal(usage.limitSource, limitSource);
        assert.equal(usage.modelId, id);
        assert.equal(usage.estimatedTokens, 0, 'an empty thread has no retained memory tokens');
        assert.ok(usage.compactionThresholdTokens < contextWindowTokens, 'threshold is not the model window');
    }

    settings.update({ compactionThresholdPercent: 75 });
    assert.equal(await threshold('first/fixture'), 5_100);
});

test('fixture context limits do not fetch models.dev for a non-mock model', async (context) => {
    const { settings, storage } = await fixture(context);
    settings.update({ compactionContextTokens: 8_000, compactionThresholdPercent: 50 });
    const external = context.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
    const memory = new CompactionMemory(
        storage,
        settings,
        new OllamaGateway('http://127.0.0.1:1'),
        [],
        undefined,
        false,
    );
    const threadId = 'fixture-context';
    const resourceId = 'fixture-resource';

    await (await memory.forModel('openai/gpt-5.1')).createThread({ threadId, resourceId });
    const usage = await memory.contextWindow(threadId, resourceId, 'openai/gpt-5.1');

    assert.equal(usage.contextWindowTokens, 8_000);
    assert.equal(usage.limitSource, 'fallback');
    assert.equal(external.mock.callCount(), 0);
});

test('context overrides replace catalog input caps and respect live Ollama allocations', async (context) => {
    const { settings, settingsFile, storage } = await fixture(context);
    const models = new ModelCapabilitiesStore(join(settingsFile, '..', 'models.json'));
    models.save(
        JSON.stringify({
            models: {
                'fixture/raised': { contextWindowTokens: 100_000 },
                'fixture/oversized-output': { maxOutputTokens: 20_000 },
                'ollama/fixture:latest': { contextWindowTokens: 131_072, maxOutputTokens: 8_192 },
            },
        }),
        models.read().text,
    );
    context.mock.method(globalThis, 'fetch', async (url) => {
        if (url === 'http://ollama.test/api/ps') {
            return Response.json({ models: [{ model: 'fixture:latest', context_length: 4_096 }] });
        }

        assert.equal(url, 'https://models.dev/api.json');
        const limit = { context: 16_000, input: 10_000, output: 4_000 };

        return Response.json({ fixture: { models: { raised: { limit }, 'oversized-output': { limit } } } });
    });
    const memory = new CompactionMemory(storage, settings, new OllamaGateway('http://ollama.test'), [], models);
    const thread = { threadId: 'overridden-context', resourceId: 'fixture' };
    await (await memory.forModel('fixture/raised')).createThread(thread);

    for (const [modelId, window, budget, source] of [
        ['fixture/raised', 100_000, 81_600, 'override'],
        ['fixture/oversized-output', 16_000, 8_500, 'catalog'],
        ['ollama/fixture:latest', 4_096, 2_611, 'ollama'],
    ]) {
        const usage = await memory.contextWindow(thread.threadId, thread.resourceId, modelId);
        assert.equal(usage.contextWindowTokens, window, modelId);
        assert.equal(usage.workingContextTokens, budget, modelId);
        assert.equal(usage.limitSource, source, modelId);
    }
});

test('ChatGPT uses OpenAI catalog limits and respects a smaller summarizer window', async (context) => {
    const { settings, storage } = await fixture(context);
    settings.update({ workingContextTokens: 1_000_000 });
    context.mock.method(globalThis, 'fetch', async () =>
        Response.json({
            openai: {
                models: {
                    worker: { limit: { context: 500_000, output: 16_000 } },
                    summary: { limit: { context: 128_000, output: 8_192 } },
                },
            },
            unrelated: { models: { worker: { limit: { context: 4_096 } } } },
        }),
    );
    const memory = new CompactionMemory(storage, settings, new OllamaGateway('http://ollama.test'), []);
    const threshold = async (id) =>
        (await memory.forModel(id)).getMergedThreadConfig().observationalMemory.observation.messageTokens;

    assert.equal(await threshold('chatgpt/worker'), 321_628);
    assert.equal(await threshold('openai/worker'), 321_628);
    assert.equal(await threshold('unrelated/worker'), 1_671, 'other providers keep their own limits');
    settings.update({ compactionModelId: 'chatgpt/summary' });
    assert.equal(await threshold('chatgpt/worker'), 68_668, 'the observer must fit its own context window');
});

test('the working budget bounds large models and refreshes thresholds without enlarging small limits', async (context) => {
    const { settings, storage } = await fixture(context);
    context.mock.method(globalThis, 'fetch', async () =>
        Response.json({
            fixture: {
                models: {
                    large: { limit: { context: 1_000_000 } },
                    small: { limit: { context: 4_096 } },
                },
            },
        }),
    );
    const memory = new CompactionMemory(storage, settings, new OllamaGateway('http://ollama.test'), []);
    const configuration = async () =>
        (await memory.forModel('fixture/large')).getMergedThreadConfig().observationalMemory;
    const defaults = await configuration();
    assert.equal(defaults.observation.messageTokens, 661_628, 'Auto uses the model budget without a fixed ceiling');
    assert.equal(defaults.reflection.observationTokens, 16_000);
    await (await memory.forModel('fixture/large')).createThread({ threadId: 'working-budget', resourceId: 'working' });
    assert.equal(
        (await memory.contextWindow('working-budget', 'working', 'fixture/large')).workingContextTokens,
        843_036,
    );
    settings.update({ workingContextTokens: 60_000 });
    assert.equal((await configuration()).observation.messageTokens, 38_400);
    assert.equal((await configuration()).reflection.observationTokens, 12_000);
    settings.update({ workingContextTokens: 40_000 });
    assert.equal((await configuration()).observation.messageTokens, 25_600);
    assert.equal(
        (await memory.contextWindow('working-budget', 'working', 'fixture/large')).workingContextTokens,
        40_000,
    );
    settings.update({ workingContextTokens: null });
    assert.equal((await configuration()).observation.messageTokens, 661_628, 'returning to Auto removes the ceiling');
    settings.update({ workingContextTokens: 60_000, compactionModelId: 'fixture/small' });
    assert.equal(
        (await configuration()).observation.messageTokens,
        1_671,
        'a smaller summarizer remains authoritative',
    );
    assert.equal(
        (await memory.contextWindow('working-budget', 'working', 'fixture/large')).workingContextTokens,
        2_611,
    );
    settings.update({ compactionModelId: null, workingContextTokens: 1_024, compactionThresholdPercent: 100 });
    assert.equal(
        (await configuration()).observation.messageTokens,
        820,
        'the minimum budget reserves summary space even at 100%',
    );
    settings.update({ workingContextTokens: 10_000_000 });
    assert.equal(
        (await memory.forModel('fixture/small')).getMergedThreadConfig().observationalMemory.observation.messageTokens,
        2_089,
    );
});

test('working budget settings migrate old files and reject invalid updates atomically', async (context) => {
    const { settingsFile } = await fixture(context);
    await writeFile(settingsFile, JSON.stringify({ compactionThresholdPercent: 65 }));
    const settings = new SettingsStore(settingsFile);
    assert.equal(settings.get().workingContextTokens, null);
    assert.equal(settings.get().compactionThresholdPercent, 65);

    for (const value of [null, 1_024, 10_000_000, 45_000]) {
        settings.update({ workingContextTokens: value });
        assert.equal(new SettingsStore(settingsFile).get().workingContextTokens, value);
    }

    for (const value of [1_023, 10_000_001, 40_000.5, '60000']) {
        assert.throws(() => settings.update({ workingContextTokens: value, compactionThresholdPercent: 1 }), {
            status: 400,
        });
        assert.equal(settings.get().workingContextTokens, 45_000);
        assert.equal(new SettingsStore(settingsFile).get().compactionThresholdPercent, 65);
    }

    await writeFile(settingsFile, JSON.stringify({ workingContextTokens: -1 }));
    assert.equal(new SettingsStore(settingsFile).get().workingContextTokens, null);
});

test('compaction settings persist and invalid settings leave the saved values intact', async (context) => {
    const { settings, settingsFile, storage } = await fixture(context);
    assert.throws(() => settings.update({ compactionThresholdPercent: 101 }), { status: 400 });
    assert.equal(settings.get().compactionThresholdPercent, 80);
    settings.update({ compactionContextTokens: 8_000, compactionModelId: null, compactionThresholdPercent: 25 });
    const reopened = new SettingsStore(settingsFile);
    assert.equal(reopened.get().compactionModelId, null);
    assert.equal(reopened.get().compactionContextTokens, 8_000);
    assert.equal(reopened.get().compactionThresholdPercent, 25);

    context.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
    const memory = new CompactionMemory(storage, reopened, new OllamaGateway('http://ollama.test'), []);
    const config = (await memory.forModel('private/fixture')).getMergedThreadConfig().observationalMemory;
    assert.equal(config.observation.messageTokens, 1_020);
    assert.equal(
        (await memory.forModel('chatgpt/unknown')).getMergedThreadConfig().observationalMemory.observation
            .messageTokens,
        1_020,
        'an unavailable catalog still uses the configured fallback without guessing model limits',
    );
});

test('context endpoints return retained memory only for the requested workspace session', async (context) => {
    const directory = await mkdtemp(join(tmpdir(), 'htp-context-routes-'));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const workspace = join(directory, 'workspace');
    await mkdir(workspace);
    const runtime = await startRuntime({ env: { HOME: directory, COPILOT_HOME: join(directory, '.copilot') } });
    context.after(() => runtime.stop());
    const call = runtime.call;
    const quick = await call('POST', '/htp/sessions', { modelId: 'mock/scripted' });
    await call('POST', '/htp/workspaces/open', { path: workspace });
    const scoped = await call('POST', '/htp/sessions', { workspacePath: workspace, modelId: 'mock/scripted' });
    const quickPath = `/htp/sessions/${quick.id}`;
    const scopedPath = `/htp/sessions/${scoped.id}`;
    const query = `?workspace=${encodeURIComponent(workspace)}`;

    const initial = await call('GET', `${quickPath}/context-window`);
    assert.equal(initial.estimatedTokens, 0);
    assert.equal(initial.modelId, 'mock/scripted');
    assert.equal(initial.limitSource, 'fallback');
    const observed = observe(runtime.client, 'quick', quick.id);
    context.after(() => observed.close());
    await observed.waitFor((event) => event.type === 'display_state_changed', { label: 'initial session state' });
    const content = 'Context route unique fixture message';
    await call('POST', `${quickPath}/messages`, { content });
    await observed.waitFor((event) => event.type === 'agent_end' && event.reason === 'complete');
    const snapshot = await call('GET', `${quickPath}/context`);
    assert.equal(snapshot.scope, 'memory');
    assert.ok(snapshot.usage.estimatedTokens > 0);
    assert.match(JSON.stringify(snapshot.messages), /Context route unique fixture message/);
    assert.equal(snapshot.lastModelRequest, undefined, 'tracing was not enabled by context inspection');
    assert.equal((await call('GET', '/htp/settings')).conversationTracing, false);
    assert.deepEqual((await call('GET', `${scopedPath}/context${query}`)).messages, []);

    for (const endpoint of ['context', 'context-window']) {
        assert.equal((await call('GET', `${quickPath}/${endpoint}${query}`, undefined, { raw: true })).status, 404);
        assert.equal((await call('GET', `${scopedPath}/${endpoint}`, undefined, { raw: true })).status, 404);
        assert.equal(
            (await call('GET', `/htp/sessions/nonexistent/${endpoint}`, undefined, { raw: true })).status,
            404,
        );
    }
});

test('inspecting a stored context does not recreate its session or restore a disabled mode', async (context) => {
    const directory = await mkdtemp(join(tmpdir(), 'htp-context-stored-'));
    const env = { HOME: directory, COPILOT_HOME: directory, HTP_MOCK_MODEL: '1' };
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    let runtime;
    context.after(async () => {
        await runtime?.shutdown();
        await rm(directory, { recursive: true, force: true });

        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    const originalFetch = fetch;
    context.mock.method(globalThis, 'fetch', (url, init) => {
        const target = new URL(typeof url === 'string' || url instanceof URL ? url : url.url);

        return target.hostname === '127.0.0.1'
            ? originalFetch(url, init)
            : Promise.resolve(Response.json({ providers: {} }));
    });
    await mkdir(join(directory, 'agents'));
    await writeFile(
        join(directory, 'agents', 'context-fixture.agent.md'),
        '---\nname: context-fixture\ndescription: Stored-context fixture\n---\nFixture mode.',
    );
    runtime = await startInProcessRuntime({
        token: 'context-fixture-token',
        rendererOrigin: 'http://localhost',
        dataDir: directory,
        appRoot: directory,
    });
    const manager = runtime.services.workspaces;
    const workspace = manager.quick();
    const created = await manager.createSession({ modeId: 'agent:context-fixture', modelId: 'mock/scripted' });
    const agent = workspace.customizations.agents.find(({ id }) => id === 'agent:context-fixture');
    assert.ok(agent?.toggleId);
    await manager.setCustomizationEnabled(agent.toggleId, false);
    const controller = workspace.built.controller;
    assert.equal(await controller.getSession(created.id), undefined);
    const before = await controller.queryThreadById({ threadId: created.id });
    assert.equal(before.metadata.currentModeId, 'agent:context-fixture');

    for (const endpoint of ['context', 'context-window']) {
        const response = await fetch(`${runtime.url}/htp/sessions/${created.id}/${endpoint}`, {
            headers: { Authorization: 'Bearer context-fixture-token' },
        });

        assert.equal(response.status, 200);
        const output = await response.json();
        assert.equal((output.usage ?? output).modelId, 'mock/scripted');
    }

    assert.equal(await controller.getSession(created.id), undefined);
    assert.deepEqual((await controller.queryThreadById({ threadId: created.id })).metadata, before.metadata);
});

test('automatic and manual compaction use the configured summarizer and keep the original history', async (context) => {
    const { settings, storage } = await fixture(context);
    settings.update({
        compactionContextTokens: 32_768,
        workingContextTokens: 1_024,
        compactionThresholdPercent: 5,
        compactionModelId: 'mock/summary',
    });
    const sampled = [];
    let failSummary = false;
    const first =
        'The Orion migration must retain its original deployment window and the team approved moving the final audit to Friday morning.';
    const next =
        'Continue the work and explain whether the rollout plan still has all the details and approvals needed to proceed.';
    const observation = 'The Orion migration audit is on Friday morning.';
    const gateway = {
        id: 'mock',
        name: 'Compaction fixture',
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
            return {
                specificationVersion: 'v2',
                provider: 'mock',
                modelId,
                supportedUrls: {},
                async doGenerate() {
                    throw new Error('The fixture uses streaming only');
                },
                async doStream({ prompt }) {
                    if (modelId === 'summary' && failSummary) {
                        throw new Error('Synthetic observer failure');
                    }

                    sampled.push({ modelId, prompt });
                    const text =
                        modelId === 'summary'
                            ? [
                                  '<observations>',
                                  'Date: Nov 27, 2026',
                                  `* 🔴 (10:00) ${observation}`,
                                  '</observations>',
                              ].join('\n')
                            : 'I have the plan.';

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
    const memory = new CompactionMemory(storage, settings, new OllamaGateway('http://ollama.test'), [gateway]);
    const progress = new GoalProgress(storage);
    const checkpoints = new GoalProgressProcessor(progress);
    const controller = new AgentController({
        includeDefaultGateways: false,
        id: 'compaction-controller',
        storage,
        gateways: [gateway],
        agent: new Agent({
            id: 'compaction-agent',
            name: 'Compaction agent',
            instructions: 'Help with the rollout.',
            model: 'mock/main',
            inputProcessors: [checkpoints],
            outputProcessors: [checkpoints],
        }),
        modes: [{ id: 'build', defaultModelId: 'mock/main' }],
        memory: ({ requestContext }) => memory.forModel(requestContext.get('controller')?.session.modelId),
    });

    context.after(() => controller.destroy());
    const session = await controller.createSession({ id: 'compaction-session' });
    await session.sendMessage({ content: first, untilIdle: true });
    await session.sendMessage({ content: next, untilIdle: true });

    assert.ok(sampled.some(({ modelId, prompt }) => modelId === 'summary' && JSON.stringify(prompt).includes(first)));
    const lastRequest = sampled.findLast(({ modelId }) => modelId === 'main');
    const input = JSON.stringify(lastRequest?.prompt);
    assert.ok(input.includes(observation), 'the primary model should receive the committed observation');
    assert.ok(input.includes(next), 'the current question stays verbatim');
    assert.equal(input.includes(first), false, 'the summarized text should no longer occupy raw prompt space');
    const { messages } = await controller.queryThreadMessages({
        threadId: session.thread.getId(),
        page: 0,
        perPage: 20,
    });

    assert.ok(JSON.stringify(messages).includes(first), 'the full transcript should remain in storage');
    const automaticallyCompacted = await memory.context(
        session.thread.getId(),
        session.identity.getResourceId(),
        'mock/main',
    );

    assert.equal(automaticallyCompacted.scope, 'memory');
    assert.equal(automaticallyCompacted.usage.hasObservations, true);
    assert.match(automaticallyCompacted.systemMessage, /Orion migration audit is on Friday morning/);
    assert.doesNotMatch(JSON.stringify(automaticallyCompacted.messages), /retain its original deployment window/);

    settings.update({ compactionContextTokens: 20_000, workingContextTokens: 60_000, compactionThresholdPercent: 80 });
    const manual = await controller.createSession({ id: 'manual-compaction-session', resourceId: 'manual-fixture' });
    const threadId = manual.thread.getId();
    const thread = await controller.queryThreadById({ threadId });
    const state = await storage.getStore('threadState');
    await state.setState({
        threadId,
        type: 'goal',
        value: {
            id: 'rollout-audit-goal',
            objective: 'Finish the rollout audit',
            status: 'paused',
            runsUsed: 0,
            startedAt: Date.now(),
            updatedAt: Date.now(),
        },
    });
    await state.setState({
        threadId,
        type: 'task',
        value: [
            {
                id: 'audit',
                content: 'Run the outstanding rollout audit',
                status: 'pending',
                activeForm: 'Auditing the rollout',
            },
        ],
    });
    sampled.length = 0;
    await manual.sendMessage({ content: first, untilIdle: true });
    assert.equal(
        sampled.some(({ modelId }) => modelId === 'summary'),
        false,
    );
    const before = await memory.context(threadId, thread.resourceId, 'mock/main');
    assert.equal(before.usage.hasObservations, false);
    assert.ok(before.usage.estimatedTokens > 0);
    assert.match(JSON.stringify(before.messages), /retain its original deployment window/);
    const sampledBeforeInspection = sampled.length;
    const usage = await memory.contextWindow(threadId, thread.resourceId, 'mock/main');
    assert.equal(usage.estimatedTokens, before.usage.estimatedTokens);
    assert.equal(sampled.length, sampledBeforeInspection, 'inspecting context does not invoke a model');

    const recap = await memory.recap(threadId, thread.resourceId, 'mock/main');
    assert.ok(recap.includes(observation));
    const events = [];
    const emit = (event) => events.push(event);
    assert.equal(
        await memory.compact(threadId, thread.resourceId, 'mock/main', emit),
        true,
        'recap leaves context available',
    );
    assert.deepEqual(
        events.map((event) => event.type),
        ['om_observation_start', 'om_observation_end'],
    );
    assert.equal(events[0].cycleId, events[1].cycleId);
    assert.ok(events[0].tokensToObserve > 0);
    assert.ok(events[1].observationTokens > 0);
    const after = await memory.context(threadId, thread.resourceId, 'mock/main');
    assert.ok(after.usage.hasObservations);
    assert.match(after.systemMessage, /Orion migration audit is on Friday morning/);
    assert.ok(after.continuationMessage);
    assert.doesNotMatch(JSON.stringify(after.messages), /retain its original deployment window/);
    assert.ok(after.usage.messageTokens < before.usage.messageTokens);
    assert.ok(after.usage.observationTokens > 0);
    assert.equal(
        await memory.compact(threadId, thread.resourceId, 'mock/main', emit),
        false,
        'no messages remain to compact',
    );
    assert.equal(events.length, 2, 'a no-op does not report an observation cycle');
    const sampledAfterCompaction = sampled.length;
    assert.equal(
        await memory.compact(threadId, thread.resourceId, 'mock/main'),
        false,
        'compaction without an event listener is also a no-op when no messages remain',
    );
    assert.equal(sampled.length, sampledAfterCompaction, 'repeated compaction does not invoke the summarizer');
    await manual.sendMessage({ content: next, untilIdle: true });
    const manualInput = JSON.stringify(sampled.findLast(({ modelId }) => modelId === 'main')?.prompt);
    assert.ok(manualInput.includes(observation));
    assert.ok(manualInput.includes(next));
    assert.equal(manualInput.includes(first), false);
    assert.ok(
        manualInput.includes('Run the outstanding rollout audit'),
        'the durable checkpoint survives real context compaction',
    );
    assert.ok(
        manualInput.includes('nextTaskId'),
        'the next actionable native task is restored separately from conversation history',
    );
    assert.equal(
        (await progress.read(threadId)).goalStatus,
        'paused',
        'restoring a checkpoint does not resume its goal',
    );
    const history = await controller.queryThreadMessages({ threadId, page: 0, perPage: 20 });
    assert.ok(JSON.stringify(history.messages).includes(first));
    sampled.length = 0;
    assert.equal(await memory.compact(threadId, thread.resourceId, 'mock/main'), true);
    const freshSummary = sampled.find(({ modelId }) => modelId === 'summary');
    assert.ok(freshSummary, 'new messages invoke the configured summarizer');
    assert.ok(JSON.stringify(freshSummary.prompt).includes(next), 'new messages remain eligible for compaction');
    assert.equal(
        JSON.stringify(freshSummary.prompt).includes(first),
        false,
        'later compaction does not reprocess the previously summarized conversation',
    );

    const failed = await controller.createSession({ id: 'failed-compaction-session', resourceId: 'failed-fixture' });
    await failed.sendMessage({ content: first, untilIdle: true });
    failSummary = true;
    events.length = 0;
    await assert.rejects(memory.compact(failed.thread.getId(), failed.identity.getResourceId(), 'mock/main', emit), {
        status: 502,
    });
    assert.deepEqual(
        events.map((event) => event.type),
        ['om_observation_start', 'om_observation_failed'],
    );
    assert.equal(events[0].cycleId, events[1].cycleId);
    assert.match(
        JSON.stringify(
            (await memory.context(failed.thread.getId(), failed.identity.getResourceId(), 'mock/main')).messages,
        ),
        /retain its original deployment window/,
    );
});

test('a manual reflection failure is not masked by a later successful observation end', async (context) => {
    const { settings, storage } = await fixture(context);
    const memory = new CompactionMemory(storage, settings, new OllamaGateway('http://ollama.test'), []);
    const native = await memory.forModel('mock/main');
    const threadId = 'reflection-hooks';
    const resourceId = 'fixture';
    await native.createThread({ threadId, resourceId });
    const engine = await native.omEngine;
    // Mastra classifies provider errors. Simulate its documented continue-policy hook boundary:
    // observation succeeds, but reflection reports an error before observe() returns.
    context.mock.method(engine, 'observe', async ({ hooks }) => {
        await hooks.onObservationStart();
        await hooks.onReflectionStart();
        await hooks.onReflectionEnd({ error: new Error('Synthetic reflector failure') });
        await hooks.onObservationEnd({});

        return { observed: true, reflected: false };
    });
    const events = [];
    await assert.rejects(
        memory.compact(threadId, resourceId, 'mock/main', (event) => events.push(event)),
        {
            status: 502,
        },
    );
    assert.deepEqual(
        events.map((event) => event.type),
        ['om_observation_start', 'om_reflection_start', 'om_reflection_failed', 'om_observation_end'],
    );
    assert.equal(events[1].cycleId, events[2].cycleId);
    assert.equal(events[0].cycleId, events[3].cycleId);
});

test('an unexpected manual engine rejection terminates the started compaction cycle', async (context) => {
    const { settings, storage } = await fixture(context);
    const memory = new CompactionMemory(storage, settings, new OllamaGateway('http://ollama.test'), []);
    const native = await memory.forModel('mock/main');
    const threadId = 'interrupted-hooks';
    const resourceId = 'fixture';
    await native.createThread({ threadId, resourceId });
    const engine = await native.omEngine;
    // Defensive path if a future engine implementation throws without its terminal hook.
    context.mock.method(engine, 'observe', async ({ hooks }) => {
        await hooks.onObservationStart();

        throw new Error('Synthetic interruption');
    });
    const events = [];
    await assert.rejects(
        memory.compact(threadId, resourceId, 'mock/main', (event) => events.push(event)),
        {
            status: 502,
        },
    );
    assert.deepEqual(
        events.map((event) => event.type),
        ['om_observation_start', 'om_observation_failed'],
    );
    assert.equal(events[0].cycleId, events[1].cycleId);
});

test('an observation that did not commit never reports successful compaction', async (context) => {
    const { settings, storage } = await fixture(context);
    const memory = new CompactionMemory(storage, settings, new OllamaGateway('http://ollama.test'), []);
    const native = await memory.forModel('mock/main');
    const threadId = 'uncommitted-hooks';
    const resourceId = 'fixture';
    await native.createThread({ threadId, resourceId });
    const engine = await native.omEngine;
    // Engine commits can be superseded; completion without provider error is not a committed observation.
    context.mock.method(engine, 'observe', async ({ hooks }) => {
        await hooks.onObservationStart();
        await hooks.onObservationEnd({});

        return { observed: false, reflected: false };
    });
    const events = [];
    assert.equal(await memory.compact(threadId, resourceId, 'mock/main', (event) => events.push(event)), false);
    assert.deepEqual(
        events.map((event) => event.type),
        ['om_observation_start', 'om_observation_failed'],
    );
    assert.equal(events[1].error, 'No new observations were committed.');
    assert.equal(events[0].cycleId, events[1].cycleId);
});
