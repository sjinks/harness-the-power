import assert from 'node:assert/strict';
import test from 'node:test';
import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { ModelRouterLanguageModel } from '@mastra/core/llm';
import { vireonixFetch } from '../dist/runtime/gateways/vireonix.js';
import { collectModelGateways } from '../dist/runtime/plugins/registry.js';
import { createVireonixPlugin } from '../dist/runtime/plugins/vireonix.js';

const { Headers, Response, TextEncoder, ReadableStream } = globalThis;

test('Vireonix uses gateway-owned auth for the SDK catalog and model resolution without global readiness state', async (t) => {
    const original = process.env.VIREONIX_READY;
    delete process.env.VIREONIX_READY;
    t.after(() => {
        if (original === undefined) {
            delete process.env.VIREONIX_READY;
        } else {
            process.env.VIREONIX_READY = original;
        }
    });
    let models = ['fixture-model'];
    let failure = false;
    let requests = 0;
    const inference = [];
    const unexpected = [];
    t.mock.method(globalThis, 'fetch', async (input, init) => {
        const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);

        if (url.href === 'https://vireonix.ai/v1/chat/completions') {
            const request = JSON.parse(init.body);
            inference.push({ model: request.model, authorization: new Headers(init.headers).get('authorization') });
            const chunk = { id: 'fixture-chat', created: 1, model: request.model, object: 'chat.completion.chunk' };
            const events = [
                { vireonix: { trace: 'fixture' } },
                { ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello' } }] },
                { ...chunk, choices: [{ index: 0, delta: { content: '.' } }] },
                { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
            ];

            return new Response(
                events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n',
                {
                    headers: { 'Content-Type': 'text/event-stream' },
                },
            );
        }

        if (url.href !== 'https://vireonix.ai/v1/models') {
            unexpected.push(url.origin);

            throw new Error('Unexpected fixture fetch');
        }

        requests += 1;

        return Response.json(
            { object: 'list', data: models.map((id) => ({ id, object: 'model' })) },
            { status: failure ? 503 : 200 },
        );
    });

    const plugin = createVireonixPlugin();
    const gateways = collectModelGateways([plugin]);
    const [gateway] = gateways;
    assert.equal(plugin.id, 'htp.vireonix');
    assert.equal(gateway.id, 'vireonix');
    // The legacy SDK fallback cannot satisfy auth. The gateway hook must do so.
    const legacyAuth = t.mock.method(gateway, 'getApiKey', async () => '');
    const [another] = collectModelGateways([createVireonixPlugin()]);
    const agent = new Agent({
        id: 'fixture',
        name: 'Fixture',
        instructions: 'Fixture',
        model: 'vireonix/fixture-model',
    });
    const controller = new AgentController({
        id: 'vireonix-fixture',
        agent,
        defaultModeId: 'ask',
        modes: [{ id: 'ask', name: 'Ask' }],
        includeDefaultGateways: false,
        gateways,
    });

    t.after(async () => {
        await controller.destroy();
        assert.deepEqual(unexpected, []);
    });

    assert.equal(requests, 0, 'composition cannot trigger discovery');
    const discovered = await controller.listAvailableModels();
    const entry = discovered.find(({ id }) => id === 'vireonix/fixture-model');
    assert.equal(entry?.hasApiKey, true);
    assert.equal(process.env.VIREONIX_READY, undefined);
    assert.equal(entry?.apiKeyEnvVar, undefined, 'the UI must not show a synthetic environment variable');

    const router = new ModelRouterLanguageModel('vireonix/fixture-model', gateways);
    assert.equal(await router.resolveApiProviderId(), 'vireonix.chat');
    const { stream } = await router.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Fixture prompt' }] }],
    });
    const parts = await Array.fromAsync(stream);

    assert.equal(
        parts
            .filter(({ type }) => type === 'text-delta')
            .map(({ delta }) => delta)
            .join(''),
        'Hello.',
    );
    assert.equal(parts.at(-1)?.type, 'finish');
    assert.deepEqual(inference, [{ model: 'fixture-model', authorization: null }]);
    assert.equal(legacyAuth.mock.callCount(), 0, 'catalog and inference must use the gateway auth hook');
    assert.equal(process.env.VIREONIX_READY, undefined);

    // A pre-existing user-defined variable must not be changed by either instance.
    process.env.VIREONIX_READY = 'fixture-unrelated';
    models = [];
    assert.deepEqual(await another.fetchProviders(), {});
    assert.ok((await gateway.fetchProviders()).vireonix, 'the first cache belongs only to that gateway instance');
    assert.equal(process.env.VIREONIX_READY, 'fixture-unrelated');

    gateway.invalidate();
    controller.invalidateAvailableModelsCache();
    assert.deepEqual(await controller.listAvailableModels(), []);
    assert.equal(process.env.VIREONIX_READY, 'fixture-unrelated');

    // A syntactically valid error response must never be accepted as a catalog.
    failure = true;
    models = ['unexpected-error-model'];
    const requestsBeforeFailure = requests;
    gateway.invalidate();
    assert.deepEqual(await gateway.fetchProviders(), {});
    assert.equal(requests, requestsBeforeFailure + 1);
    assert.equal(process.env.VIREONIX_READY, 'fixture-unrelated');
});

test('Vireonix stream adapter drops only companion metadata; preserves multiple deltas, fragmented UTF-8 and DONE', async (t) => {
    const metadata = 'data: {"vireonix":{"trace":"fixture"}}';
    const first = 'data: {"choices":[{"delta":{"content":"Привіт"}}]}';
    const second = 'data: {"choices":[{"delta":{"content":" world"}}],"vireonix":{}}';
    const error = 'data: {"error":{"message":"fixture error"},"vireonix":{}}';
    const done = 'data: [DONE]';
    const encoder = new TextEncoder();
    const firstBatch = encoder.encode([metadata, first, second].join('\r\n\r\n') + '\r\n\r\n');
    // Split inside the Ukrainian word. Once the rest arrives it includes two complete, ordinary frames in one read.
    const split = firstBatch.indexOf(0xd0) + 1;
    assert.ok(split > 0);
    const chunks = [firstBatch.slice(0, split), firstBatch.slice(split), encoder.encode(error + '\n\n' + done)];
    t.mock.method(
        globalThis,
        'fetch',
        async () =>
            new Response(
                new ReadableStream({
                    start(stream) {
                        for (const chunk of chunks) stream.enqueue(chunk);
                        stream.close();
                    },
                }),
                { headers: { 'content-type': 'text/event-stream', 'content-length': '100' } },
            ),
    );

    const response = await vireonixFetch('https://fixture.invalid');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    assert.equal(response.headers.get('content-length'), null);
    assert.equal(await response.text(), [first, second, error, done].join('\n\n') + '\n\n');
});
