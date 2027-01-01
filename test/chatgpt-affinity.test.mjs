import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MASTRA_RESOURCE_ID_KEY, MASTRA_THREAD_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { ModelRouterLanguageModel } from '@mastra/core/llm';
import { startRuntime } from '../dist/runtime/runtime.js';
import { createChatGptAffinity } from '../dist/runtime/chatgpt-affinity.js';
import { ChatGptGateway } from '../dist/runtime/gateways/chatgpt.js';
import { FORKED_SUBAGENT } from '../dist/runtime/subagent-depth.js';
import { WorkspaceManager } from '../dist/runtime/workspaces.js';

const { Headers, Response } = globalThis;
const MODEL = 'chatgpt/gpt-6.2-sol';

const persistedContext = (resourceId, threadId) =>
    new RequestContext([
        [MASTRA_RESOURCE_ID_KEY, resourceId],
        [MASTRA_THREAD_ID_KEY, threadId],
    ]);

test('persisted ChatGPT affinity is deterministic across contexts and controller factories, scoped by resource and thread', () => {
    const firstController = createChatGptAffinity();
    const recreatedController = createChatGptAffinity();
    const original = firstController(MODEL, persistedContext('workspace-a', 'thread-a'));
    const sameThread = recreatedController(MODEL, persistedContext('workspace-a', 'thread-a'));
    const otherResource = firstController(MODEL, persistedContext('workspace-b', 'thread-a'));
    const otherThread = firstController(MODEL, persistedContext('workspace-a', 'thread-b'));

    assert.match(original, /^[a-f0-9]{64}$/);
    assert.equal(sameThread, original, 'persisted affinity survives fresh contexts and controller recreation');
    assert.notEqual(otherResource, original, 'resource identity is part of the affinity scope');
    assert.notEqual(otherThread, original, 'thread identity is part of the affinity scope');
});

test('memoryless and forked ChatGPT runs keep stable but independent affinities', () => {
    const affinity = createChatGptAffinity();
    const memoryless = new RequestContext();
    const memorylessOther = new RequestContext();
    const parentContext = persistedContext('workspace-a', 'thread-a');
    const parentId = affinity(MODEL, parentContext);
    const forked = persistedContext('workspace-a', 'thread-a');
    forked.set(FORKED_SUBAGENT, true);
    const forkedOther = persistedContext('workspace-a', 'thread-a');
    forkedOther.set(FORKED_SUBAGENT, true);

    const memorylessId = affinity(MODEL, memoryless);
    const forkedId = affinity(MODEL, forked);
    assert.equal(affinity(MODEL, memoryless), memorylessId, 'one memoryless run reuses its generated affinity');
    assert.notEqual(affinity(MODEL, memorylessOther), memorylessId, 'separate memoryless runs are isolated');
    assert.equal(affinity(MODEL, forked), forkedId, 'one fork reuses its generated affinity');
    assert.notEqual(forkedId, parentId, 'a fork does not inherit its parent thread affinity');
    assert.notEqual(affinity(MODEL, forkedOther), forkedId, 'separate forks are isolated');
});

test('ChatGPT affinity skips other providers and missing contexts, while partial identity stays run-scoped', () => {
    const affinity = createChatGptAffinity();
    const partialContexts = [
        [
            new RequestContext([[MASTRA_THREAD_ID_KEY, 'thread-a']]),
            new RequestContext([[MASTRA_THREAD_ID_KEY, 'thread-a']]),
        ],
        [
            new RequestContext([[MASTRA_RESOURCE_ID_KEY, 'workspace-a']]),
            new RequestContext([[MASTRA_RESOURCE_ID_KEY, 'workspace-a']]),
        ],
        [persistedContext('', 'thread-a'), persistedContext('', 'thread-a')],
    ];

    assert.equal(affinity('openai/gpt-6.2-sol', persistedContext('workspace-a', 'thread-a')), undefined);
    assert.equal(affinity(MODEL, undefined), undefined);
    assert.equal(affinity('chatgpt', persistedContext('workspace-a', 'thread-a')), undefined);

    for (const [partial, partialOther] of partialContexts) {
        const partialId = affinity(MODEL, partial);
        assert.match(partialId, /^[a-f0-9]{64}$/);
        assert.equal(affinity(MODEL, partial), partialId, 'partial identity is stable within its request context');
        assert.notEqual(affinity(MODEL, partialOther), partialId, 'partial identity is not promoted to durable scope');
    }
});

test('gateway omits malformed ChatGPT affinity hints from the request headers', async (context) => {
    let requestHeaders;
    context.mock.method(globalThis, 'fetch', async (url, init) => {
        assert.equal(url, 'https://api.openai.com/v1/responses');
        requestHeaders = new Headers(init.headers);
        const events = [
            { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'fixture' } },
            { type: 'response.output_text.delta', output_index: 0, item_id: 'fixture', delta: 'Done.' },
            { type: 'response.completed', response: {} },
        ];

        return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
            headers: { 'Content-Type': 'text/event-stream' },
        });
    });
    const gateway = new ChatGptGateway(async () => ({ accountId: 'fixture-account', accessToken: 'fixture-access' }));
    const model = new ModelRouterLanguageModel(MODEL, [gateway]);

    for (const hint of [undefined, null, 123, '', 'not-a-64-character-hex-id', `${'a'.repeat(64)}\r\n`]) {
        const { stream } = await model.doStream({
            prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello.' }] }],
            providerOptions: { htp: { chatGptSessionId: hint } },
        });

        await Array.fromAsync(stream);
        assert.equal(requestHeaders.get('session-id'), null);
        assert.equal(requestHeaders.get('session_id'), null);
    }
});

test('runtime sends stable ChatGPT affinity per persisted thread without changing stateless request options', async (context) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'htp-chatgpt-affinity-'));
    const previousCopilotHome = process.env.COPILOT_HOME;
    process.env.COPILOT_HOME = dataDir;
    let runtime;
    const sessionIds = [];
    context.after(async () => {
        const controller = runtime?.services.workspaces.quick()?.built?.controller;

        for (const sessionId of sessionIds) {
            await controller?.deleteSession({ sessionId });
        }

        await runtime?.shutdown();
        await rm(dataDir, { recursive: true, force: true });

        if (previousCopilotHome === undefined) {
            delete process.env.COPILOT_HOME;
        } else {
            process.env.COPILOT_HOME = previousCopilotHome;
        }
    });

    const requests = [];
    const loopbackFetch = fetch;
    context.mock.method(globalThis, 'fetch', async (url, init) => {
        const target = new URL(typeof url === 'string' || url instanceof URL ? url : url.url);

        if (target.hostname === '127.0.0.1') {
            return loopbackFetch(url, init);
        }

        if (target.href === 'https://api.openai.com/v1/models') {
            return Response.json({
                models: [{ slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', visibility: 'list' }],
            });
        }

        if (target.href === 'https://api.openai.com/v1/responses') {
            requests.push({ body: JSON.parse(init.body), headers: new Headers(init.headers) });
            const events = [
                { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'fixture' } },
                { type: 'response.output_text.delta', output_index: 0, item_id: 'fixture', delta: 'Done.' },
                { type: 'response.completed', response: {} },
            ];

            return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
                headers: { 'Content-Type': 'text/event-stream' },
            });
        }

        if (target.hostname === 'api.netlify.com') {
            return Response.json({ providers: {} });
        }

        return new Response(null, { status: 503 });
    });

    runtime = await startRuntime({
        token: 'fixture-token',
        dataDir,
        appRoot: dataDir,
        rendererOrigin: 'http://localhost',
        chatGptAccess: async () => ({ accountId: 'fixture-account', accessToken: 'fixture-access' }),
    });
    runtime.services.settings.update({ conversationTracing: false });

    const call = async (route, body) => {
        const response = await fetch(`${runtime.url}/htp/${route}`, {
            method: body === undefined ? 'GET' : 'POST',
            body: body === undefined ? undefined : JSON.stringify(body),
            headers: { Authorization: 'Bearer fixture-token' },
        });

        assert.equal(response.status, 200, `unexpected response from ${route}`);

        return response.json();
    };

    await call('models');

    const first = await call('sessions', { modelId: MODEL });
    sessionIds.push(first.id);
    const separate = await call('sessions', { modelId: MODEL });
    sessionIds.push(separate.id);
    const workspace = runtime.services.workspaces.quick();
    const firstSession = await WorkspaceManager.resume(workspace, first.id);
    const separateSession = await WorkspaceManager.resume(workspace, separate.id);
    await firstSession.sendMessage({ content: 'Affinity turn one', untilIdle: true });
    await firstSession.sendMessage({ content: 'Affinity turn two', untilIdle: true });
    await separateSession.sendMessage({ content: 'Separate affinity thread', untilIdle: true });

    const requestFor = (text) => {
        const request = requests.find(({ body }) => JSON.stringify(body.input).includes(text));
        assert.ok(request, `missing Responses request for ${text}`);

        return request;
    };
    const firstRequest = requestFor('Affinity turn one');
    const secondRequest = requestFor('Affinity turn two');
    const separateRequest = requestFor('Separate affinity thread');
    const firstId = firstRequest.headers.get('session-id');
    const separateId = separateRequest.headers.get('session-id');

    assert.match(firstId, /^[a-f0-9]{64}$/);
    assert.equal(secondRequest.headers.get('session-id'), firstId, 'turns on one persisted thread share affinity');
    assert.match(separateId, /^[a-f0-9]{64}$/);
    assert.notEqual(separateId, firstId, 'separate persisted threads receive independent affinity');

    for (const { body } of [firstRequest, secondRequest, separateRequest]) {
        assert.doesNotMatch(
            JSON.stringify(body),
            /chatGptSessionId/u,
            'private provider options never enter the JSON payload',
        );
        assert.equal(body.model, 'gpt-6.2-sol');
        assert.equal(body.stream, true);
        assert.equal(body.store, false);
        assert.deepEqual(body.reasoning, { summary: 'auto' });

        for (const field of ['session_id', 'session-id', 'sessionId', 'chatGptSessionId', 'htp']) {
            assert.equal(Object.hasOwn(body, field), false, `${field} remains header-only`);
        }

        for (const field of ['max_output_tokens', 'temperature', 'top_p', 'previous_response_id']) {
            assert.equal(Object.hasOwn(body, field), false, `${field} remains unsupported for ChatGPT plan usage`);
        }
    }
});
