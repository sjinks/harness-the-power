import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startRuntime } from '../dist/runtime/runtime.js';
import { guardFetch } from './helpers/guarded-fetch.mjs';

test('runtime shutdown closes open event streams after service teardown', { timeout: 15_000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'htp-shutdown-stream-'));
    const env = { HOME: root, COPILOT_HOME: root, OLLAMA_HOST: 'http://127.0.0.1:1', HTP_MOCK_MODEL: '1' };
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    const unexpected = [];
    t.mock.method(
        globalThis,
        'fetch',
        guardFetch(globalThis.fetch, (message) => unexpected.push(message)),
    );
    let runtime;
    const abort = new AbortController();
    t.after(async () => {
        abort.abort();

        try {
            await runtime?.shutdown();
            assert.deepEqual(unexpected, []);
        } finally {
            await rm(root, { recursive: true, force: true });

            for (const [key, value] of Object.entries(previous)) {
                if (value === undefined) {
                    delete process.env[key];
                } else {
                    process.env[key] = value;
                }
            }
        }
    });
    runtime = await startRuntime({
        token: 'shutdown-fixture',
        rendererOrigin: 'http://localhost',
        dataDir: root,
        appRoot: root,
        testProviderCatalogEnabled: true,
    });
    const response = await fetch(`${runtime.url}/htp/events`, {
        headers: { Authorization: 'Bearer shutdown-fixture' },
        signal: abort.signal,
    });

    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/u);

    const reader = response.body.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);

    // Keep this connection open until the runtime itself shuts down.
    await runtime.shutdown();
    await reader.read().catch(() => undefined);
});
