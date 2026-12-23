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
const { AppController } = await server.ssrLoadModule('/src/renderer/state/controller.ts');

test('a pending Customizations response preserves the MCP skill catalog delivered by an event', async (t) => {
    const response = Promise.withResolvers();
    t.mock.getter(AppController.prototype, 'api', () => ({ customizations: () => response.promise }));
    const app = new AppController();
    const loading = app.loadCustomizations();
    const skill = {
        name: 'greetings',
        description: 'Greet a visitor',
        uri: 'skill://fixture/greetings/SKILL.md',
        verifiable: true,
    };
    const docs = { name: 'docs', status: 'connected', skills: [skill] };
    app.handleEvent({ type: 'mcp-status', workspacePath: '', servers: [docs] });
    response.resolve({ workspacePath: '', mcpServers: [{ name: 'docs', status: 'connecting' }] });
    await loading;
    assert.deepEqual(app.state.customizations.mcpServers[0].skills, [skill]);

    app.handleEvent({ type: 'mcp-status', workspacePath: '', servers: [{ name: 'docs', status: 'stopped' }] });
    assert.equal(app.state.customizations.mcpServers[0].skills, undefined);
});

test('reconnecting the event stream refreshes a catalog after a missed stop event', async (t) => {
    const stopped = Promise.withResolvers();
    const available = { workspacePath: '', mcpServers: [{ name: 'docs', skills: [{ name: 'greetings' }] }] };
    const offline = { workspacePath: '', mcpServers: [{ name: 'docs', status: 'stopped' }] };
    const app = new AppController();
    app.set({ customizations: available });
    t.mock.getter(AppController.prototype, 'api', () => ({
        customizations: () => {
            stopped.resolve();
            return Promise.resolve(offline);
        },
    }));
    app.handleEventStreamStatus(true);
    app.handleEventStreamStatus(false);
    app.handleEventStreamStatus(true);
    await stopped.promise;
    await setImmediate();
    assert.deepEqual(app.state.customizations.mcpServers, offline.mcpServers);
});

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
