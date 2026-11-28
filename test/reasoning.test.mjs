import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startRuntime } from '../dist/runtime/runtime.js';
import { WorkspaceManager } from '../dist/runtime/workspaces.js';

const { Response } = globalThis;

test('saved reasoning effort governs the actual provider requests', async (context) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'htp-reasoning-'));
    let runtime;
    let closeSession;
    const env = { ...process.env };
    process.env.COPILOT_HOME = dataDir;
    process.env.OPENAI_API_KEY = 'fixture-openai';
    process.env.ANTHROPIC_API_KEY = 'fixture-anthropic';
    context.after(async () => {
        await closeSession?.();
        await runtime?.shutdown();
        await rm(dataDir, { recursive: true, force: true });
        for (const key of ['COPILOT_HOME', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) {
            if (env[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = env[key];
            }
        }
    });
    const reasoningModel = 'chatgpt/gpt-5';
    const otherModel = 'chatgpt/gpt-4o';
    const requests = [];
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
                    { slug: 'gpt-5', display_name: 'GPT-5', visibility: 'list' },
                    { slug: 'gpt-4o', display_name: 'GPT-4o', visibility: 'list' },
                ],
            });
        }
        if (target.href === 'https://api.openai.com/v1/responses') {
            const request = JSON.parse(init.body);
            requests.push(request);
            const id = `message_${requests.length}`;
            return streamed([
                { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id } },
                { type: 'response.output_text.delta', item_id: id, output_index: 0, delta: 'Hello.' },
                { type: 'response.completed', response: {} },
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
        if (target.href === 'https://models.dev/api.json') {
            return Response.json({
                openai: {
                    env: ['OPENAI_API_KEY'],
                    npm: '@ai-sdk/openai',
                    api: 'https://api.openai.com/v1',
                    models: { 'gpt-5': {} },
                },
                anthropic: {
                    env: ['ANTHROPIC_API_KEY'],
                    npm: '@ai-sdk/anthropic',
                    api: 'https://api.anthropic.com/v1',
                    models: { 'claude-sonnet-4-6': {} },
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
        'minimal',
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
        reasoning: { modelId: reasoningModel, effort: 'minimal' },
    });
    assert.equal(response.status, 200);
    const created = await response.json();
    const workspace = runtime.services.workspaces.quick();
    const { controller } = workspace.built;
    closeSession = () => controller.deleteSession({ sessionId: created.id });
    let session = await WorkspaceManager.resume(workspace, created.id);
    async function send(content, expectedModel, expectedEffort) {
        const count = requests.length;
        await session.sendMessage({ content, untilIdle: true });
        const request = requests
            .slice(count)
            .find(({ input, messages }) => JSON.stringify(input ?? messages).includes(content));
        assert.equal(request?.model, expectedModel);
        assert.equal(request.reasoning?.effort ?? request.output_config?.effort, expectedEffort);
    }

    await send('First fixture prompt', 'gpt-5', 'minimal');
    const change = (modelId, effort) => call(`sessions/${created.id}/reasoning`, 'PUT', { modelId, effort });
    assert.equal((await change(reasoningModel, 'high')).status, 200);
    assert.equal((await change(reasoningModel, 'xhigh')).status, 400);
    await controller.deleteSession({ sessionId: created.id });
    session = await WorkspaceManager.resume(workspace, created.id);
    assert.deepEqual((await (await call(`sessions/${created.id}`)).json()).reasoning, {
        modelId: reasoningModel,
        effort: 'high',
    });
    await send('Resumed fixture prompt', 'gpt-5', 'high');

    await session.model.switch(otherModel);
    assert.equal((await change(reasoningModel, 'low')).status, 409);
    await send('Different model fixture prompt', 'gpt-4o', undefined);

    await session.model.switch(reasoningModel);
    assert.equal((await change(reasoningModel, null)).status, 200);
    await send('Default effort fixture prompt', 'gpt-5', undefined);

    for (const modelId of ['openai/gpt-5', 'anthropic/claude-sonnet-4-6']) {
        await context.test(`${modelId} receives the saved effort in its native request`, async () => {
            await session.model.switch(modelId);
            assert.equal((await change(modelId, 'medium')).status, 200);
            await send(`Fixture prompt for ${modelId}`, modelId.split('/')[1], 'medium');
        });
    }
});
