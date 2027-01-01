import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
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
