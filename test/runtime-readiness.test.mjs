import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Mastra } from '@mastra/core/mastra';
import { A2aListener } from '../dist/runtime/integrations/a2a/listener.js';
import { TelegramService } from '../dist/runtime/telegram.js';
import { startRuntime } from '../dist/runtime/runtime.js';
import { WorkspaceManager } from '../dist/runtime/workspaces.js';
import { guardFetch } from './helpers/guarded-fetch.mjs';

async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'htp-readiness-'));
    const probe = createServer();
    probe.listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const { port } = probe.address();
    await new Promise((resolve, reject) => probe.close((error) => (error ? reject(error) : resolve())));
    const env = { HOME: root, COPILOT_HOME: root, OLLAMA_HOST: 'http://127.0.0.1:1', HTP_MOCK_MODEL: '1' };
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    t.after(() => {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    });
    const unexpected = [];
    t.mock.method(
        globalThis,
        'fetch',
        guardFetch(globalThis.fetch, (message) => unexpected.push(message)),
    );
    t.after(async () => {
        await rm(root, { recursive: true, force: true });
        assert.deepEqual(unexpected, []);
    });
    const options = {
        port,
        token: 'readiness-fixture',
        rendererOrigin: 'http://localhost',
        dataDir: root,
        appRoot: root,
        testProviderCatalogEnabled: true,
    };
    const request = (path, init = {}) =>
        fetch(`http://127.0.0.1:${port}${path}`, {
            ...init,
            headers: { Authorization: 'Bearer readiness-fixture', ...init.headers },
        });

    return { options, request };
}

test('HTTP remains unavailable until complete services are published', { timeout: 15_000 }, async (t) => {
    const { options, request } = await fixture(t);
    const reached = Promise.withResolvers();
    const release = Promise.withResolvers();
    const open = WorkspaceManager.prototype.open;
    t.mock.method(WorkspaceManager.prototype, 'open', async function (...args) {
        reached.resolve();
        await release.promise;

        return open.apply(this, args);
    });
    const pending = startRuntime(options);
    let runtime;

    try {
        await Promise.race([
            reached.promise,
            pending.then(() => assert.fail('Runtime was published before opening Quick Chat')),
        ]);
        const early = await request('/htp/bootstrap');
        assert.equal(early.status, 503);
        assert.deepEqual(await early.json(), { error: 'Runtime is starting or stopping.' });

        const earlyNative = await request('/api/agents');
        assert.equal(earlyNative.status, 503);
        assert.deepEqual(await earlyNative.json(), { error: 'Runtime is starting or stopping.' });

        for (const path of ['/htp/a2a', '/htp/settings/telegram', '/htp/modes']) {
            const earlyConnector = await request(path);
            assert.equal(earlyConnector.status, 503);
            assert.deepEqual(await earlyConnector.json(), { error: 'Runtime is starting or stopping.' });
        }

        const earlyMergery = await request('/htp/mergery/reply', { method: 'POST' });
        assert.equal(earlyMergery.status, 503);
        assert.deepEqual(await earlyMergery.json(), { error: 'Runtime is starting or stopping.' });

        // The native A2A bypass is blocked independently of readiness.
        assert.equal((await request('/api/a2a/fixture')).status, 404);
        release.resolve();
        runtime = await pending;

        const ready = await request('/htp/bootstrap');
        assert.equal(ready.status, 200);
        assert.equal((await ready.json()).name, 'harness-the-power');
        const native = await request('/api/agents');
        assert.equal(native.status, 200);
        assert.ok(Object.keys(await native.json()).length > 0, 'the native route is registered and populated');

        const a2a = await request('/htp/a2a');
        assert.equal(a2a.status, 200);
        assert.equal((await a2a.json()).enabled, false);
        const telegram = await request('/htp/settings/telegram');
        assert.equal(telegram.status, 200);
        const settings = await telegram.json();
        assert.equal(settings.status, 'off');
        assert.equal(settings.tokenConfigured, false);
        assert.equal(Object.hasOwn(settings, 'botToken'), false);

        for (const path of ['/htp/a2a', '/htp/settings/telegram', '/htp/modes']) {
            const unauthorized = await request(path, { headers: { Authorization: 'Bearer incorrect' } });
            assert.equal(unauthorized.status, 401);
        }

        const unauthorizedMergery = await request('/htp/mergery/reply', {
            method: 'POST',
            headers: { Authorization: 'Bearer incorrect' },
        });

        assert.equal(unauthorizedMergery.status, 401);
        const malformedMergery = await request('/htp/mergery/reply', { method: 'POST' });
        assert.equal(malformedMergery.status, 400);
        assert.deepEqual(await malformedMergery.json(), { error: 'Invalid Mergery assignment settings.' });
    } finally {
        release.resolve();
        runtime ??= await pending.catch(() => undefined);
        await runtime?.shutdown();
    }
});

test('failure during service construction closes the bound listener', { timeout: 15_000 }, async (t) => {
    const { options, request } = await fixture(t);
    const reached = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.mock.method(WorkspaceManager.prototype, 'open', async () => {
        reached.resolve();
        await release.promise;

        throw new Error('synthetic initialization failure');
    });
    const pending = startRuntime(options);
    const rejected = assert.rejects(pending, /synthetic initialization failure/u);

    try {
        await reached.promise;
        assert.equal((await request('/htp/bootstrap')).status, 503);
    } finally {
        release.resolve();
        await rejected;
    }

    await assert.rejects(request('/htp/bootstrap'));
});

test('a TCP bind failure rejects startup instead of leaving a pending runtime', { timeout: 15_000 }, async (t) => {
    const { options } = await fixture(t);
    const occupied = createServer();
    occupied.listen(options.port, '127.0.0.1');
    await once(occupied, 'listening');
    t.after(() => new Promise((resolve) => occupied.close(resolve)));

    await assert.rejects(startRuntime(options), { code: 'EADDRINUSE' });
});

// Wrap actual resource cleanup, then simulate failures. The assertions check
// that one failing connector does not suppress the following cleanup stages.
function observeTeardown(t, { a2aError, telegramError } = {}) {
    const calls = [];

    for (const [owner, method, name, failure] of [
        [A2aListener.prototype, 'close', 'a2a', a2aError],
        [TelegramService.prototype, 'shutdown', 'telegram', telegramError],
        [WorkspaceManager.prototype, 'shutdown', 'workspaces'],
        [Mastra.prototype, 'shutdown', 'mastra'],
    ]) {
        const original = owner[method];
        t.mock.method(owner, method, async function (...args) {
            calls.push(name);
            await original.apply(this, args);

            if (failure) {
                throw failure;
            }
        });
    }

    return calls;
}

test(
    'late startup failure drains both connectors before workspace teardown, even if cleanup fails',
    { timeout: 15_000 },
    async (t) => {
        const { options, request } = await fixture(t);
        const reached = Promise.withResolvers();
        const release = Promise.withResolvers();
        const startupError = new Error('fixture worker startup failed');
        const a2aError = new Error('fixture A2A close failed');
        const telegramError = new Error('fixture Telegram shutdown failed');
        const calls = observeTeardown(t, { a2aError, telegramError });
        let protocolUrl;

        // Start the real protocol socket on loopback so rejection of the runtime's
        // later startup stage must close both the protocol and administration ports.
        const create = A2aListener.createRecoverable;
        t.mock.method(A2aListener, 'createRecoverable', async (input) => {
            const listener = await create(input);
            const view = await listener.configure({ enabled: true, requireAuthentication: true });
            protocolUrl = view.url;

            return listener;
        });
        t.mock.method(Mastra.prototype, 'startWorkers', async () => {
            reached.resolve();
            await release.promise;

            throw startupError;
        });

        const pending = startRuntime(options);
        const rejected = assert.rejects(pending, (error) => {
            assert.ok(error instanceof AggregateError);
            assert.deepEqual(error.errors, [startupError, a2aError, telegramError]);

            return true;
        });

        try {
            await Promise.race([
                reached.promise,
                pending.then(() => assert.fail('Runtime was published before its workers started')),
            ]);
            assert.ok(protocolUrl);
            assert.equal((await fetch(protocolUrl + '/unknown')).status, 404);

            for (const path of ['/htp/a2a', '/htp/settings/telegram', '/htp/modes']) {
                assert.equal((await request(path)).status, 503);
            }
        } finally {
            release.resolve();
            await rejected;
        }

        assert.deepEqual(calls, ['a2a', 'telegram', 'workspaces', 'mastra']);
        await assert.rejects(request('/htp/bootstrap'));
        await assert.rejects(fetch(protocolUrl + '/unknown'));
    },
);

test(
    'shutdown closes both connectors and the HTTP listeners even if both connector closers fail',
    { timeout: 15_000 },
    async (t) => {
        const { options, request } = await fixture(t);
        const runtime = await startRuntime(options);

        try {
            const response = await request('/htp/a2a', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled: true, requireAuthentication: true }),
            });

            assert.equal(response.status, 200);
            const { url } = await response.json();
            assert.ok(url);

            const a2aError = new Error('fixture A2A close failed');
            const telegramError = new Error('fixture Telegram shutdown failed');
            const calls = observeTeardown(t, { a2aError, telegramError });
            const closing = runtime.shutdown();
            assert.equal(runtime.shutdown(), closing);
            await assert.rejects(closing, (error) => {
                assert.ok(error instanceof AggregateError);
                assert.deepEqual(error.errors, [a2aError, telegramError]);

                return true;
            });
            assert.deepEqual(calls, ['a2a', 'telegram', 'workspaces', 'mastra']);
            await assert.rejects(request('/htp/bootstrap'));
            await assert.rejects(fetch(url + '/unknown'));
        } finally {
            await runtime.shutdown().catch(() => undefined);
        }
    },
);

test(
    'connector services and administration remain isolated between runtime instances',
    { timeout: 15_000 },
    async (t) => {
        const { options, request } = await fixture(t);
        const first = await startRuntime(options);
        let second;

        try {
            second = await startRuntime({ ...options, dataDir: join(options.dataDir, 'other'), port: 0 });
            assert.notEqual(first.services.a2a, second.services.a2a);
            assert.notEqual(first.services.telegram, second.services.telegram);

            const configureFirst = (path, settings) =>
                request(path, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(settings),
                });
            const a2a = await configureFirst('/htp/a2a', { enabled: true, requireAuthentication: true });
            assert.equal(a2a.status, 200);
            assert.ok((await a2a.json()).url);
            const telegram = await configureFirst('/htp/settings/telegram', {
                enabled: false,
                senderIds: ['123'],
                workspacePath: '',
                modeId: 'build',
            });

            assert.equal(telegram.status, 200);
            assert.deepEqual((await telegram.json()).senderIds, ['123']);

            const other = async (path) => {
                const response = await fetch(second.url + path, {
                    headers: { Authorization: 'Bearer readiness-fixture' },
                });

                assert.equal(response.status, 200);

                return response.json();
            };

            assert.equal((await other('/htp/a2a')).enabled, false);
            assert.deepEqual((await other('/htp/settings/telegram')).senderIds, []);
            await first.shutdown();
            assert.equal((await other('/htp/a2a')).enabled, false);
            assert.equal((await other('/htp/settings/telegram')).status, 'off');
        } finally {
            try {
                await second?.shutdown();
            } finally {
                await first.shutdown();
            }
        }
    },
);

test(
    'a partially started Telegram contribution is closed before workspace teardown',
    { timeout: 15_000 },
    async (t) => {
        const { options, request } = await fixture(t);
        const startupError = new Error('fixture Telegram startup failed');
        const teardown = observeTeardown(t);
        t.mock.method(TelegramService.prototype, 'start', () => {
            throw startupError;
        });

        await assert.rejects(startRuntime(options), (error) => error === startupError);
        assert.deepEqual(teardown, ['a2a', 'telegram', 'workspaces', 'mastra']);
        await assert.rejects(request('/htp/bootstrap'));
    },
);
