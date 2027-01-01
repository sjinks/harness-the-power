import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ReadableStream } from 'node:stream/web';
import { TextEncoder } from 'node:util';
import { ModelsDevGateway } from '@mastra/core/llm';
import { createMergeryReply } from '../dist/electron/integrations/mergery/reply.js';
import { MergeryError } from '../dist/electron/integrations/mergery/client.js';
import { createBuiltinGateways } from '../dist/runtime/gateways/builtins.js';
import { createA2aRoutes } from '../dist/runtime/integrations/a2a/routes.js';
import { createMergeryReplyHandler } from '../dist/runtime/integrations/mergery/http.js';
import { MergerySessionState } from '../dist/runtime/integrations/mergery/session-state.js';
import { workspaceToolsConfig } from '../dist/runtime/tools.js';
import { WORKSPACE_TOOLS } from '@mastra/core/workspace';
import { Hono } from 'hono';

const { Response } = globalThis;

const runtime = {
    type: 'ready',
    url: 'http://127.0.0.1:12345',
    token: 'fixture-token',
    port: 12345,
    generation: 1,
};
const preferences = {
    workspacePath: '/fixture',
    modeId: 'ask',
    modelId: 'mock/scripted',
    autoApprove: false,
    autoPublish: false,
    assignmentPrompt: 'Reply',
    instructions: '',
};
const logger = { warn: () => undefined };

test('Mergery runtime adapter uses the current host, authenticates and delivers fragmented NDJSON in order', async () => {
    const events = [
        { type: 'session', id: 'fixture-session' },
        { type: 'working' },
        { type: 'done', text: 'Привіт', reviewRequired: true },
    ];
    const bytes = new TextEncoder().encode(events.map((event) => JSON.stringify(event) + '\n').join(''));
    const signal = new AbortController().signal;
    const observed = [];
    let state = { type: 'starting' };
    let calls = 0;
    const reply = createMergeryReply(
        () => state,
        logger,
        async (url, init) => {
            calls++;
            assert.equal(url.href, 'http://127.0.0.1:12345/htp/mergery/reply');
            assert.equal(init.method, 'POST');
            assert.deepEqual(init.headers, {
                Authorization: 'Bearer fixture-token',
                'Content-Type': 'application/json',
            });
            assert.equal(init.redirect, 'error');
            assert.equal(init.signal, signal);
            assert.deepEqual(JSON.parse(init.body), {
                input: 'fixture',
                ...preferences,
                conversationKey: 'conversation',
                globalInstructions: 'global',
                scratchKey: 'scratch',
            });

            return new Response(
                new ReadableStream({
                    start(controller) {
                        // One-byte chunks split both JSON tokens and multi-byte UTF-8 characters.
                        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
                        controller.close();
                    },
                }),
            );
        },
    );

    await assert.rejects(reply('fixture', signal, preferences, assert.fail), /runtime is unavailable/);
    assert.equal(calls, 0);
    state = runtime;
    const result = await reply(
        'fixture',
        signal,
        preferences,
        (event) => observed.push(event),
        'conversation',
        'global',
        'scratch',
    );

    assert.equal(result, 'Привіт');
    assert.deepEqual(observed, events);
    assert.equal(calls, 1);
});

test('Mergery runtime adapter preserves HTTP and streaming failure signals', async () => {
    const signal = new AbortController().signal;
    const errors = [
        [400, /Invalid Mergery assignment settings/],
        [422, /selected Mergery model is unavailable/],
        [424, /Could not open Mergery Scratch/],
        [503, /Configure a default model/],
        [500, /could not generate a complete/],
    ];

    for (const [status, message] of errors) {
        const reply = createMergeryReply(
            () => runtime,
            logger,
            async () => new Response(null, { status }),
        );

        await assert.rejects(reply('fixture', signal, preferences, assert.fail), (error) => {
            assert.ok(error instanceof MergeryError);
            assert.match(error.message, message);
            if (status === 400) assert.equal(error.status, 400);

            return true;
        });
    }

    let cancelled = false;
    const reply = createMergeryReply(
        () => runtime,
        logger,
        async () =>
            new Response(
                new ReadableStream({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode('{"type":"error","message":"fixture failure"}\n'));
                    },
                    cancel() {
                        cancelled = true;
                    },
                }),
            ),
    );
    const observed = [];
    await assert.rejects(
        reply('fixture', signal, preferences, (event) => observed.push(event)),
        /fixture failure/,
    );
    assert.deepEqual(observed, [{ type: 'error', message: 'fixture failure' }]);
    assert.equal(cancelled, true);
    const disconnected = createMergeryReply(
        () => runtime,
        logger,
        async () => new Response('{"type":"working"}\n'),
    );

    await assert.rejects(
        disconnected('fixture', signal, preferences, () => undefined),
        /session disconnected/,
    );
});

test('Mergery handler verifies auth and payload before obtaining workspace capabilities', async () => {
    const app = new Hono();
    app.post(
        '/htp/mergery/reply',
        createMergeryReplyHandler({
            state: new MergerySessionState(),
            token: 'fixture-token',
            dataDir: '/unused',
            log: logger,
            getWorkspaces: assert.fail,
        }),
    );
    assert.equal((await app.request('/htp/mergery/reply', { method: 'POST' })).status, 401);
    assert.equal(
        (
            await app.request('/htp/mergery/reply', {
                method: 'POST',
                headers: { Authorization: 'Bearer fixture-token', 'Content-Type': 'application/json' },
                body: JSON.stringify({ input: 'fixture', modelId: 'mock/scripted', routerId: 'router:fixture' }),
            })
        ).status,
        400,
    );
});

test('A2A route registration is lazy and preserves all existing route methods', () => {
    const routes = createA2aRoutes(assert.fail);
    assert.deepEqual(
        routes.map(({ path, method }) => [path, method]),
        [
            ['/htp/a2a', 'GET'],
            ['/htp/a2a', 'PUT'],
            ['/htp/a2a/reset', 'POST'],
            ['/htp/a2a/publications', 'POST'],
            ['/htp/a2a/publications/:id', 'DELETE'],
            ['/htp/a2a/callers', 'POST'],
            ['/htp/a2a/callers/:id', 'DELETE'],
        ],
    );
});

test('built-in adapters preserve order, per-runtime identity and explicit mock/ChatGPT selection', (t) => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('Gateway construction must not fetch'));
    const options = { reasoningOverride: assert.fail, mockModel: false, testProviderCatalogEnabled: false };
    const standard = createBuiltinGateways(options);
    assert.deepEqual(
        standard.gateways.map(({ id }) => id),
        ['ollama', 'vireonix', 'models.dev'],
    );
    assert.equal(standard.ollama, standard.gateways[0]);
    assert.equal(standard.chatGpt, undefined);
    const demo = createBuiltinGateways({
        ...options,
        chatGptAccess: assert.fail,
        providerApiKey: assert.fail,
        mockModel: true,
    });

    assert.deepEqual(
        demo.gateways.map(({ id }) => id),
        ['ollama', 'vireonix', 'models.dev', 'chatgpt', 'mock'],
    );
    assert.equal(demo.ollama, demo.gateways[0]);
    assert.equal(demo.chatGpt, demo.gateways[3]);
    assert.notEqual(demo.ollama, standard.ollama);
    assert.notEqual(demo.gateways[1], standard.gateways[1]);
    assert.equal(fetch.mock.callCount(), 0);
});

test('the explicit fixture catalog excludes live discovery independently of the mock model', async (t) => {
    const discovered = { fixture: { name: 'Discovered catalog' } };
    const discovery = t.mock.method(ModelsDevGateway.prototype, 'fetchProviders', async () => discovered);

    for (const mockModel of [false, true]) {
        for (const testProviderCatalogEnabled of [false, true]) {
            const { gateways } = createBuiltinGateways({
                reasoningOverride: assert.fail,
                mockModel,
                testProviderCatalogEnabled,
                chatGptAccess: assert.fail,
            });
            const gateway = gateways.find(({ id }) => id === 'models.dev');
            const previousCalls = discovery.mock.callCount();

            assert.ok(gateway);
            assert.equal(
                gateways.some(({ id }) => id === 'mock'),
                mockModel,
            );
            const catalog = await gateway.fetchProviders();

            if (testProviderCatalogEnabled) {
                assert.equal(
                    gateways.some(({ id }) => id === 'vireonix' || id === 'chatgpt'),
                    false,
                );
                assert.deepEqual(Object.keys(catalog), ['openai', 'deepseek']);
                assert.deepEqual(catalog.openai.models, ['gpt-5.1']);
                assert.deepEqual(catalog.deepseek.models, ['deepseek-v4-pro']);
                assert.equal(discovery.mock.callCount(), previousCalls);
            } else {
                assert.equal(
                    gateways.some(({ id }) => id === 'vireonix'),
                    true,
                );
                assert.equal(
                    gateways.some(({ id }) => id === 'chatgpt'),
                    true,
                );
                assert.deepEqual(catalog, discovered);
                assert.equal(discovery.mock.callCount(), previousCalls + 1);
            }
        }
    }
});

test('Mergery session state does not cross runtime instances, and releases completed sessions', () => {
    const first = new MergerySessionState();
    const second = new MergerySessionState();
    const key = 'matching-conversation-key';
    const id = 'same-thread-in-two-runtimes';

    assert.equal(first.reserveConversation(key), true);
    assert.equal(first.reserveConversation(key), false);
    assert.equal(second.reserveConversation(key), true);

    const a = first.beginSession(id, 'first private prompt');
    const b = second.beginSession(id, 'second private prompt');
    assert.equal(first.promptForSession(id), 'first private prompt');
    assert.equal(second.promptForSession(id), 'second private prompt');

    first.backgroundProcessExited({ threadId: id, pid: '123', exitCode: 7 });
    assert.equal(a.exits.get('123'), 7);
    assert.equal(b.exits.size, 0);

    first.finishSession(id);
    first.releaseConversation(key);
    assert.equal(first.promptForSession(id), undefined);
    assert.equal(first.reserveConversation(key), true);
    assert.equal(second.promptForSession(id), 'second private prompt');
    assert.equal(second.reserveConversation(key), false);

    first.backgroundProcessExited({ threadId: id, pid: '456', exitCode: 1 });
    assert.equal(a.exits.has('456'), false);
    assert.equal(b.exits.has('456'), false);
});

test('workspace tools need no channel and forward only the narrow background-exit metadata when supplied', () => {
    const key = WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND;
    const withoutChannel = workspaceToolsConfig();
    assert.equal(withoutChannel[key].backgroundProcesses?.onExit, undefined);
    assert.equal(withoutChannel[key].name, 'execute_command');

    const received = [];
    const configured = workspaceToolsConfig((event) => received.push(event));
    configured[key].backgroundProcesses.onExit({
        threadId: 'fixture-thread',
        pid: '123',
        exitCode: 7,
        stdout: 'private workspace text',
        stderr: 'private error',
        resourceId: 'fixture-resource',
        runId: 'fixture-run',
    });

    assert.deepEqual(received, [{ threadId: 'fixture-thread', pid: '123', exitCode: 7 }]);
});
