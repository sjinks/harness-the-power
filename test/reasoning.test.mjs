import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MastraClient } from '@mastra/client-js';
import { startRuntime } from '../dist/runtime/runtime.js';
import { WorkspaceManager } from '../dist/runtime/workspaces.js';

const { Headers, Response } = globalThis;

test('saved reasoning effort governs the actual provider requests', async (context) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'htp-reasoning-'));
    let runtime;
    let closeSession;
    const env = { ...process.env };
    const fixtureEnv = {
        COPILOT_HOME: dataDir,
        OPENAI_API_KEY: 'fixture-openai',
        ANTHROPIC_API_KEY: 'fixture-anthropic',
        ZHIPU_API_KEY: 'fixture-zhipu',
        GOOGLE_API_KEY: 'fixture-google',
        DEEPSEEK_API_KEY: 'fixture-deepseek',
        OPENROUTER_API_KEY: 'fixture-openrouter',
    };

    Object.assign(process.env, fixtureEnv);
    context.after(async () => {
        await closeSession?.();
        await runtime?.shutdown();
        await rm(dataDir, { recursive: true, force: true });

        for (const key of Object.keys(fixtureEnv)) {
            if (env[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = env[key];
            }
        }
    });
    const reasoningModel = 'chatgpt/gpt-5.1';
    const otherModel = 'chatgpt/gpt-4o';
    const requests = [];
    const sessionIds = [];
    const daybreakHeaders = [];
    await mkdir(join(dataDir, 'agents'));
    await writeFile(
        join(dataDir, 'agents', 'fixture-worker.agent.md'),
        '---\nname: fixture-worker\ndescription: Worker fixture\ntools: []\n---\nComplete the assignment.',
    );
    await writeFile(
        join(dataDir, 'agents', 'fixture-delegator.agent.md'),
        "---\nname: fixture-delegator\ndescription: Delegator fixture\ntools: ['Agent(generic)']\n---\nDelegate the assignment.",
    );
    const loopbackFetch = fetch;
    const streamed = (events) =>
        new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
            headers: { 'Content-Type': 'text/event-stream' },
        });

    // Replace the external transports so the runtime, thread storage, router and SDK run without an account.
    context.mock.method(globalThis, 'fetch', async (url, init) => {
        const target = new URL(typeof url === 'string' || url instanceof URL ? url : url.url);

        if (target.hostname === '127.0.0.1') {
            return loopbackFetch(url, init);
        }

        if (target.href === 'https://api.openai.com/v1/models') {
            return Response.json({
                models: [
                    { slug: 'gpt-5.1', display_name: 'GPT-5.1', visibility: 'list' },
                    { slug: 'gpt-4o', display_name: 'GPT-4o', visibility: 'list' },
                    { slug: 'gpt-6-sol', display_name: 'GPT-6 Sol', visibility: 'list' },
                ],
            });
        }

        if (target.href === 'https://api.openai.com/v1/responses') {
            const request = JSON.parse(init.body);
            requests.push(request);
            sessionIds.push(new Headers(init.headers).get('session-id'));
            daybreakHeaders.push(new Headers(init.headers).get('x-htp-daybreak-blue'));
            const last = request.input?.at(-1);

            if (last?.role === 'user' && JSON.stringify(last.content).includes('List fixture models')) {
                const item = {
                    type: 'function_call',
                    id: 'fc_models',
                    call_id: 'call_models',
                    name: 'list_subagent_models',
                    arguments: JSON.stringify({ query: 'chatgpt/gpt-5.1' }),
                };

                return streamed([
                    { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
                    { type: 'response.output_item.done', output_index: 0, item: { ...item, status: 'completed' } },
                    { type: 'response.completed', response: {} },
                ]);
            }

            if (last?.role === 'user' && JSON.stringify(last.content).includes('Delegate invalid display name')) {
                const item = {
                    type: 'function_call',
                    id: 'fc_invalid_model',
                    call_id: 'call_invalid_model',
                    name: 'subagent',
                    arguments: JSON.stringify({
                        agentType: 'explore',
                        task: 'Say hello',
                        modelId: 'GPT-6 Luna',
                        reasoningEffort: 'low',
                    }),
                };

                return streamed([
                    { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
                    { type: 'response.output_item.done', output_index: 0, item: { ...item, status: 'completed' } },
                    { type: 'response.completed', response: {} },
                ]);
            }

            const delegation =
                last?.role === 'user' &&
                /Delegate fixture (fresh|forked-fallback|forked-failure|forked-override|forked|allowlisted)/.exec(
                    JSON.stringify(last.content),
                );

            if (delegation) {
                const kind = delegation[1];
                const forked = kind.startsWith('forked');
                const item = {
                    type: 'function_call',
                    id: `fc_reasoning_${kind}`,
                    call_id: `call_reasoning_${kind}`,
                    name: 'subagent',
                    arguments: JSON.stringify({
                        agentType: forked ? 'agent:fixture-worker' : 'generic',
                        task: `Reasoning fixture assignment for ${kind}`,
                        ...(kind === 'forked-fallback'
                            ? {}
                            : { reasoningEffort: kind === 'forked-override' ? 'high' : 'low' }),
                        ...(forked && { forked: true, modelId: otherModel }),
                    }),
                };

                return streamed([
                    { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
                    { type: 'response.output_item.done', output_index: 0, item: { ...item, status: 'completed' } },
                    { type: 'response.completed', response: {} },
                ]);
            }

            if (last?.role === 'user' && JSON.stringify(last.content).includes('assignment for forked-failure')) {
                return Response.json({ error: { message: 'Fixture rejected the forked request' } }, { status: 400 });
            }

            const id = `message_${requests.length}`;

            return streamed([
                { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id } },
                { type: 'response.output_text.delta', item_id: id, output_index: 0, delta: 'Hello.' },
                {
                    type: 'response.completed',
                    response: {
                        usage: {
                            input_tokens: 14,
                            output_tokens: 4,
                            total_tokens: 18,
                            input_tokens_details: { cached_tokens: 7 },
                        },
                    },
                },
            ]);
        }

        if (target.origin === 'https://api.anthropic.com' && target.pathname === '/v1/messages') {
            const request = JSON.parse(init.body);
            requests.push(request);

            return streamed([
                {
                    type: 'message_start',
                    message: {
                        id: 'msg_anthropic',
                        model: request.model,
                        usage: { input_tokens: 10, output_tokens: 0 },
                    },
                },
                { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
                { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello.' } },
                { type: 'content_block_stop', index: 0 },
                { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
                { type: 'message_stop' },
            ]);
        }

        if (
            ['api.z.ai', 'open.bigmodel.cn', 'api.deepseek.com', 'openrouter.ai'].includes(target.hostname) &&
            target.pathname.endsWith('/chat/completions')
        ) {
            const request = JSON.parse(init.body);
            requests.push(request);
            const chunk = { id: 'fixture-chat', created: 1, model: request.model, object: 'chat.completion.chunk' };

            return streamed([
                { ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello.' } }] },
                { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
            ]);
        }

        if (
            target.hostname === 'generativelanguage.googleapis.com' &&
            target.pathname.endsWith(':streamGenerateContent')
        ) {
            const model = target.pathname.split('/').at(-1).split(':')[0];
            requests.push({ ...JSON.parse(init.body), model });

            return streamed([
                {
                    candidates: [{ content: { role: 'model', parts: [{ text: 'Hello.' }] }, finishReason: 'STOP' }],
                    usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
                },
            ]);
        }

        if (target.href === 'https://models.dev/api.json') {
            return Response.json({
                openai: {
                    env: ['OPENAI_API_KEY'],
                    npm: '@ai-sdk/openai',
                    api: 'https://api.openai.com/v1',
                    models: { 'gpt-5.1': {}, 'gpt-6-sol': {}, 'gpt-6.2-sol': {} },
                },
                anthropic: {
                    env: ['ANTHROPIC_API_KEY'],
                    npm: '@ai-sdk/anthropic',
                    api: 'https://api.anthropic.com/v1',
                    models: { 'claude-sonnet-4-6': {} },
                },
                zai: {
                    env: ['ZHIPU_API_KEY'],
                    api: 'https://api.z.ai/api/paas/v4',
                    models: { 'glm-4-32b-0414-128k': {}, 'glm-4.7': {}, 'glm-5.2': {}, 'glm-5.3': {} },
                },
                'zai-coding-plan': {
                    env: ['ZHIPU_API_KEY'],
                    api: 'https://api.z.ai/api/coding/paas/v4',
                    models: { 'glm-5.3': {} },
                },
                google: {
                    env: ['GOOGLE_API_KEY'],
                    npm: '@ai-sdk/google',
                    models: { 'gemini-2.5-pro': {}, 'gemini-3.1-pro-preview': {} },
                },
                deepseek: {
                    env: ['DEEPSEEK_API_KEY'],
                    api: 'https://api.deepseek.com',
                    models: { 'deepseek-v4-pro': {} },
                },
                openrouter: {
                    env: ['OPENROUTER_API_KEY'],
                    api: 'https://openrouter.ai/api/v1',
                    models: { 'z-ai/glm-5.3': {}, 'z-ai/glm-5': {} },
                },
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
    const call = (path, method = 'GET', body) =>
        fetch(`${runtime.url}/htp/${path}`, {
            method,
            body: body === undefined ? undefined : JSON.stringify(body),
            headers: { Authorization: 'Bearer fixture-token' },
        });

    const { models } = await (await call('models')).json();
    assert.deepEqual(models.find(({ id }) => id === reasoningModel)?.reasoningEfforts, [
        'none',
        'low',
        'medium',
        'high',
    ]);
    assert.equal(models.find(({ id }) => id === otherModel)?.reasoningEfforts, undefined);
    assert.ok(models.some(({ id }) => id === otherModel));

    const invalidDraft = await call('sessions', 'POST', {
        modelId: reasoningModel,
        reasoning: { modelId: reasoningModel, effort: 'max' },
    });

    assert.equal(invalidDraft.status, 400);
    assert.deepEqual(await (await call('sessions')).json(), []);

    const response = await call('sessions', 'POST', {
        modelId: reasoningModel,
        reasoning: { modelId: reasoningModel, effort: 'low' },
    });

    assert.equal(response.status, 200);
    const created = await response.json();
    const workspace = runtime.services.workspaces.quick();
    const { controller } = workspace.built;
    const messages = new MastraClient({ baseUrl: runtime.url, headers: { Authorization: 'Bearer fixture-token' } })
        .getAgentController(workspace.controllerId)
        .session(created.id);

    closeSession = () => controller.deleteSession({ sessionId: created.id });
    let session = await WorkspaceManager.resume(workspace, created.id);
    const delegationResult = async (kind) =>
        (await messages.listMessages(created.id))
            .flatMap(({ content }) => content.parts)
            .find(({ toolInvocation }) => toolInvocation?.toolCallId === `call_reasoning_${kind}`)?.toolInvocation
            .result;

    async function requestFor(content, expectedModel) {
        const count = requests.length;
        await session.sendMessage({ content, untilIdle: true });
        const request = requests
            .slice(count)
            .find(({ input, messages, contents }) => JSON.stringify(input ?? messages ?? contents).includes(content));

        assert.equal(request?.model, expectedModel);

        return request;
    }

    async function send(content, expectedModel, expectedEffort) {
        const request = await requestFor(content, expectedModel);
        assert.equal(request.reasoning?.effort ?? request.output_config?.effort, expectedEffort);
    }

    await session.sendMessage({ content: 'List fixture models', untilIdle: true });
    const discovery = (await messages.listMessages(created.id))
        .flatMap(({ content }) => content.parts)
        .find(({ toolInvocation }) => toolInvocation?.toolCallId === 'call_models')?.toolInvocation.result;

    assert.equal(discovery.currentModelId, reasoningModel);
    assert.deepEqual(discovery.models.find(({ id }) => id === reasoningModel)?.reasoningEfforts, [
        'none',
        'low',
        'medium',
        'high',
    ]);
    assert.equal(
        discovery.models.some(({ id }) => id === otherModel),
        false,
    );

    await session.sendMessage({ content: 'Delegate invalid display name', untilIdle: true });
    const invalidModel = (await messages.listMessages(created.id))
        .flatMap(({ content }) => content.parts)
        .find(({ toolInvocation }) => toolInvocation?.toolCallId === 'call_invalid_model')?.toolInvocation.result;

    assert.equal(invalidModel.isError, true);
    assert.match(invalidModel.content, /provider-qualified ID/);

    await send('First fixture prompt', 'gpt-5.1', 'low');
    const change = (modelId, effort) => call(`sessions/${created.id}/reasoning`, 'PUT', { modelId, effort });
    assert.equal((await change(reasoningModel, 'high')).status, 200);
    assert.equal((await change(reasoningModel, 'xhigh')).status, 400);
    await controller.deleteSession({ sessionId: created.id });
    session = await WorkspaceManager.resume(workspace, created.id);
    assert.deepEqual((await (await call(`sessions/${created.id}`)).json()).reasoning, {
        modelId: reasoningModel,
        effort: 'high',
    });
    await send('Resumed fixture prompt', 'gpt-5.1', 'high');

    for (const kind of ['fresh', 'forked', 'allowlisted']) {
        await context.test(`${kind} subagent uses the requested effort and stores its own token usage`, async () => {
            if (kind === 'allowlisted') {
                await session.mode.switch({ modeId: 'agent:fixture-delegator' });
            }

            const start = requests.length;
            const calls = [];
            const unsubscribe = session.subscribe((event) => {
                if (event.type === 'subagent_start') {
                    calls.push(event.toolCallId);
                }
            });

            try {
                await session.sendMessage({ content: `Delegate fixture ${kind}`, untilIdle: true });
            } finally {
                unsubscribe();
            }

            assert.deepEqual(calls, [`call_reasoning_${kind}`]);
            const sent = requests.slice(start);
            const tool = sent[0]?.tools
                ?.flatMap((entry) => (entry.type === 'namespace' ? entry.tools : [entry]))
                .find(({ name }) => name === 'subagent');

            assert.equal(tool?.parameters?.properties?.reasoningEffort?.type, 'string');
            const discoveryTool = sent[0]?.tools
                ?.flatMap((entry) => (entry.type === 'namespace' ? entry.tools : [entry]))
                .find(({ name }) => name === 'list_subagent_models');

            assert.ok(discoveryTool, `${kind} delegator can discover model IDs`);
            const delegated = sent.find(({ input }) =>
                input.some(
                    ({ role, content }) =>
                        role === 'user' && JSON.stringify(content).includes(`Reasoning fixture assignment for ${kind}`),
                ),
            );

            assert.equal(delegated?.model, 'gpt-5.1');
            assert.equal(delegated?.reasoning?.effort, 'low');
            assert.equal(sent[0].reasoning?.effort, 'high');
            assert.equal(sent.at(-1).reasoning?.effort, 'high');
            const rootAffinity = sessionIds[start];
            const childAffinity = sessionIds[start + sent.indexOf(delegated)];
            assert.match(rootAffinity, /^[a-f0-9]{64}$/);
            assert.match(childAffinity, /^[a-f0-9]{64}$/);
            assert.notEqual(
                childAffinity,
                rootAffinity,
                'a fresh or forked delegate must not borrow root-thread affinity',
            );
            assert.equal(sessionIds[start + sent.length - 1], rootAffinity, 'the parent loop keeps its own affinity');
            const result = await delegationResult(kind);
            assert.equal(result?.subagentUsage?.modelId, reasoningModel);
            assert.deepEqual(result?.subagentUsage?.usage, {
                promptTokens: 14,
                completionTokens: 4,
                cachedInputTokens: 7,
                totalTokens: 18,
            });
        });
    }

    await session.mode.switch({ modeId: 'build' });

    await context.test('a failed fork saves the model that the provider rejected', async () => {
        await session.sendMessage({ content: 'Delegate fixture forked-failure', untilIdle: true });
        const result = await delegationResult('forked-failure');
        assert.equal(result?.isError, true);
        assert.match(result.content, /Fixture rejected the forked request/);
        assert.equal(result.subagentUsage?.modelId, reasoningModel);
    });

    await context.test('a fork with an empty session model uses and saves the default model', async (t) => {
        const { agent, setDefaultModel } = workspace.built;
        setDefaultModel(reasoningModel);
        t.after(() => setDefaultModel(runtime.services.workspaces.defaultModel()));
        // Simulate an empty context model at the SDK boundary without modifying the stored session.
        const stream = agent.stream;
        t.mock.method(agent, 'stream', function (input, options) {
            const link = options.requestContext.get('controller');
            options.requestContext.set('controller', { ...link, session: { ...link.session, modelId: '' } });

            return stream.call(this, input, options);
        });
        const start = requests.length;
        await session.sendMessage({ content: 'Delegate fixture forked-fallback', untilIdle: true });
        const delegated = requests
            .slice(start)
            .find(({ input }) =>
                JSON.stringify(input.at(-1)?.content ?? '').includes('assignment for forked-fallback'),
            );
        const result = await delegationResult('forked-fallback');
        assert.equal(result?.isError, false, result?.content);
        assert.equal(delegated?.model, 'gpt-5.1');
        assert.equal(result.subagentUsage?.modelId, reasoningModel);
    });

    await session.model.switch(otherModel);
    assert.equal((await change(reasoningModel, 'low')).status, 409);
    await send('Different model fixture prompt', 'gpt-4o', undefined);

    await session.model.switch(reasoningModel);
    assert.equal((await change(reasoningModel, null)).status, 200);
    await send('Default effort fixture prompt', 'gpt-5.1', undefined);

    await context.test('models.json restricts reasoning in the picker and on the provider request path', async () => {
        const endpoint = 'settings/model-capabilities';
        const original = await (await call(endpoint)).json();
        const text = JSON.stringify({ models: { [reasoningModel]: { reasoningEfforts: ['low'] } } });
        assert.equal((await call(endpoint, 'PUT', { text, expectedText: original.text })).status, 200);

        try {
            const effective = await (await call('models')).json();
            assert.deepEqual(effective.models.find(({ id }) => id === reasoningModel).reasoningEfforts, ['low']);
            assert.equal((await change(reasoningModel, 'high')).status, 400);
            assert.equal((await change(reasoningModel, 'low')).status, 200);
            await send('Overridden effort fixture prompt', 'gpt-5.1', 'low');

            const start = requests.length;
            await session.sendMessage({ content: 'Delegate fixture forked-override', untilIdle: true });
            const delegated = requests
                .slice(start)
                .find(({ input }) =>
                    JSON.stringify(input.at(-1)?.content ?? '').includes('assignment for forked-override'),
                );

            assert.equal(delegated, undefined, 'an excluded effort must not reach a subagent provider request');
            const result = await delegationResult('forked-override');
            assert.equal(result?.isError, true);
            assert.match(result?.content, /does not support that reasoning effort/u);
        } finally {
            assert.equal((await call(endpoint, 'PUT', { text: original.text, expectedText: text })).status, 200);
        }
    });

    for (const modelId of ['openai/gpt-5.1', 'anthropic/claude-sonnet-4-6']) {
        await context.test(`${modelId} receives the saved effort in its native request`, async () => {
            await session.model.switch(modelId);
            assert.equal((await change(modelId, 'medium')).status, 200);
            await send(`Fixture prompt for ${modelId}`, modelId.split('/')[1], 'medium');
        });
    }

    const effortsFor = (id) => models.find((model) => model.id === id)?.reasoningEfforts;
    assert.deepEqual(effortsFor('zai/glm-4.7'), ['enabled', 'disabled']);
    assert.deepEqual(effortsFor('zai/glm-5.2'), ['high', 'max', 'enabled', 'disabled']);
    assert.deepEqual(effortsFor('zai/glm-5.3'), ['low', 'high', 'max']);

    for (const id of ['zai/glm-4-32b-0414-128k', 'google/gemini-2.5-pro']) {
        assert.ok(models.some((model) => model.id === id));
        assert.equal(effortsFor(id), undefined);
    }

    for (const [modelId, effort, expected] of [
        ['zai/glm-4.7', 'disabled', { thinking: { type: 'disabled' } }],
        ['zai/glm-5.3', 'max', { reasoning_effort: 'max' }],
        ['zai-coding-plan/glm-5.3', 'high', { reasoning_effort: 'high' }],
        ['deepseek/deepseek-v4-pro', 'low', { reasoning_effort: 'low' }],
        ['deepseek/deepseek-v4-pro', 'disabled', { thinking: { type: 'disabled' } }],
        ['openrouter/z-ai/glm-5.3', 'high', { reasoning: { effort: 'high' } }],
        ['openrouter/z-ai/glm-5', 'disabled', { reasoning: { enabled: false } }],
    ]) {
        await context.test(`${modelId} sends the native request for ${effort}`, async () => {
            await session.model.switch(modelId);
            assert.ok(effortsFor(modelId)?.includes(effort));
            assert.equal((await change(modelId, effort)).status, 200);
            const request = await requestFor(
                `Fixture prompt for ${modelId} with ${effort}`,
                modelId.split('/').slice(1).join('/'),
            );

            for (const [key, value] of Object.entries(expected)) {
                assert.deepEqual(request[key], value);
            }
        });
    }

    await context.test('Gemini sends the published thinking level', async () => {
        const modelId = 'google/gemini-3.1-pro-preview';
        await session.model.switch(modelId);
        assert.deepEqual(effortsFor(modelId), ['low', 'medium', 'high']);
        assert.equal((await change(modelId, 'medium')).status, 200);
        const request = await requestFor('Fixture prompt for Gemini', 'gemini-3.1-pro-preview');
        assert.equal(request.generationConfig?.thinkingConfig?.thinkingLevel, 'medium');
    });
    await session.model.switch('zai/glm-5.3');
    assert.equal((await change('zai/glm-5.3', 'disabled')).status, 400);
    assert.equal((await change('zai/glm-5.3', null)).status, 200);
    const defaultGlm = await requestFor('Default GLM fixture prompt', 'glm-5.3');
    assert.equal(defaultGlm.reasoning_effort, undefined);
    assert.equal(defaultGlm.thinking, undefined);

    await context.test('Daybreak Blue toggles the OpenAI request field on both authentication paths', async () => {
        const toggle = () => call(`sessions/${created.id}/daybreak`, 'POST');
        assert.equal((await toggle()).status, 409, 'a non-OpenAI model cannot enable Daybreak');

        for (const modelId of ['chatgpt/gpt-6-sol', 'openai/gpt-6-sol', 'openai/gpt-6.2-sol']) {
            const slug = modelId.split('/')[1];
            await session.model.switch(modelId);
            const before = await requestFor(`${modelId} before Daybreak`, slug);
            assert.equal(before.access_programs, undefined);
            const enabled = await toggle();
            assert.equal(enabled.status, 200);
            assert.deepEqual(await enabled.json(), { enabled: true, modelId });
            const active = await requestFor(`${modelId} with Daybreak`, slug);
            assert.deepEqual(active.access_programs, { cyber: 'daybreak_blue' }, modelId);
            const list = await (await call('sessions')).json();
            assert.equal(list.find(({ id }) => id === created.id).daybreakModelId, modelId);
            await session.model.switch(otherModel);
            const switched = await requestFor(`${modelId} after selecting another model`, 'gpt-4o');
            assert.equal(switched.access_programs, undefined);
            await session.model.switch(modelId);
            assert.deepEqual(await (await toggle()).json(), { enabled: false, modelId });
            const disabled = await requestFor(`${modelId} after Daybreak`, slug);
            assert.equal(disabled.access_programs, undefined);
        }

        assert.ok(
            daybreakHeaders.every((header) => header === null),
            'the internal marker never reaches OpenAI',
        );
    });
});
