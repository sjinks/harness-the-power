import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startRuntime } from '../dist/runtime/runtime.js';
import { guardFetch } from './helpers/guarded-fetch.mjs';

test('runtime shutdown closes open event streams after service teardown', { timeout: 15_000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'htp-shutdown-stream-'));
    const unexpected = [];
    t.mock.method(
        globalThis,
        'fetch',
        guardFetch(globalThis.fetch, (message) => unexpected.push(message)),
    );
    const runtime = await startRuntime({
        token: 'shutdown-fixture',
        rendererOrigin: 'http://localhost',
        dataDir: root,
        appRoot: root,
        testProviderCatalogEnabled: true,
    });
    const abort = new AbortController();
    t.after(async () => {
        abort.abort();

        try {
            await runtime.shutdown();
            assert.deepEqual(unexpected, []);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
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
