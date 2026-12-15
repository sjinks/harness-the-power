import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createServer } from 'vite';

const server = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: 'custom',
});
after(() => server.close());
const { Api } = await server.ssrLoadModule('/src/renderer/api/client.ts');

function pendingUntilAborted(signal) {
    return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('request aborted')), { once: true });
    });
}

test('closing an event stream aborts the request without reporting a disconnect', async (t) => {
    const statuses = [];
    const fetch = t.mock.method(globalThis, 'fetch', (url, options) => pendingUntilAborted(options.signal));
    const api = new Api({ serverUrl: 'http://127.0.0.1:1', token: 'fixture' });
    const close = api.events(
        () => {},
        (status) => statuses.push(status),
    );
    close();
    await setImmediate();
    assert.equal(fetch.mock.callCount(), 1);
    assert.deepEqual(statuses, []);
});

test('an unexpected stream failure reports disconnection and retries', { timeout: 3000 }, async (t) => {
    const statuses = [];
    const retry = Promise.withResolvers();
    let calls = 0;
    t.mock.method(console, 'warn', () => {});
    t.mock.method(globalThis, 'fetch', (url, options) => {
        calls += 1;
        if (calls === 1) return Promise.reject(new Error('connection lost'));
        retry.resolve();
        return pendingUntilAborted(options.signal);
    });
    const api = new Api({ serverUrl: 'http://127.0.0.1:1', token: 'fixture' });
    const close = api.events(
        () => {},
        (status) => statuses.push(status),
    );
    try {
        await retry.promise;
        assert.equal(calls, 2);
        assert.deepEqual(statuses, [false, false]);
    } finally {
        close();
    }
});
