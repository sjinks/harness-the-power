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
    const available = { workspacePath: '', mcpServers: [{ name: 'docs', skills: [{ name: 'greetings' }] }] };
    const offline = { workspacePath: '', mcpServers: [{ name: 'docs', status: 'stopped' }] };
    const app = new AppController();
    app.set({ customizations: available });
    t.mock.getter(AppController.prototype, 'api', () => ({
        customizations: async () => offline,
    }));
    app.handleEventStreamStatus(true);
    app.handleEventStreamStatus(false);
    app.handleEventStreamStatus(true);
    await setImmediate();
    assert.deepEqual(app.state.customizations.mcpServers, offline.mcpServers);
});

test('reconnecting refreshes the newly selected workspace while its catalog is pending', async (t) => {
    const first = Promise.withResolvers();
    const latest = Promise.withResolvers();
    const alpha = { workspacePath: '/alpha', mcpServers: [{ name: 'alpha' }] };
    const beta = { workspacePath: '/beta', mcpServers: [{ name: 'beta' }] };
    const requests = [];
    const app = new AppController();
    app.set({
        workspaces: [{ path: '/alpha' }, { path: '/beta' }],
        customizationsWorkspacePath: '/alpha',
        customizations: alpha,
    });
    t.mock.getter(AppController.prototype, 'api', () => ({
        customizations: (path) => {
            requests.push(path);

            return requests.length === 1 ? first.promise : latest.promise;
        },
    }));
    app.handleEventStreamStatus(true);
    const loading = app.loadCustomizations('/beta');
    app.handleEventStreamStatus(false);
    app.handleEventStreamStatus(true);
    latest.resolve(beta);
    first.resolve({ ...beta, mcpServers: [] });
    await loading;
    await setImmediate();
    assert.deepEqual(requests, ['/beta', '/beta']);
    assert.deepEqual(app.state.customizations, beta);
});

test('reconnecting retries a failed catalog load for the selected workspace', async (t) => {
    const alpha = { workspacePath: '/alpha', mcpServers: [{ name: 'alpha' }] };
    const beta = { workspacePath: '/beta', mcpServers: [{ name: 'beta' }] };
    const app = new AppController();
    const requests = [];
    app.set({
        workspaces: [{ path: '/alpha' }, { path: '/beta' }],
        customizationsWorkspacePath: '/alpha',
        customizations: alpha,
    });
    t.mock.method(app, 'fail', () => {});
    t.mock.getter(AppController.prototype, 'api', () => ({
        customizations: async (path) => {
            requests.push(path);

            if (requests.length === 1) {
                throw new Error('Runtime disconnected');
            }

            return beta;
        },
    }));
    app.handleEventStreamStatus(true);
    app.handleEventStreamStatus(false);
    await app.loadCustomizations('/beta');
    assert.equal(app.state.customizations, null);

    app.handleEventStreamStatus(true);
    await setImmediate();
    assert.deepEqual(requests, ['/beta', '/beta']);
    assert.deepEqual(app.state.customizations, beta);
});

for (const action of ['stop', 'sign-in']) {
    test(`a late MCP ${action} in the previous workspace leaves the selected catalog visible`, async (t) => {
        const completed = Promise.withResolvers();
        const requests = [];
        const alpha = { workspacePath: '/alpha', mcpServers: [{ name: 'alpha' }] };
        const beta = { workspacePath: '/beta', mcpServers: [{ name: 'beta' }] };
        const app = new AppController();
        app.set({
            workspaces: [{ path: '/alpha' }, { path: '/beta' }],
            customizationsWorkspacePath: '/alpha',
            customizations: alpha,
        });
        t.mock.getter(AppController.prototype, 'api', () => ({
            mcpAction: () => completed.promise,
            authenticateMcp: () => completed.promise,
            customizations: async (path) => {
                requests.push(path);

                return path === '/beta' ? beta : alpha;
            },
        }));
        const changing = app.changeMcpServer('alpha', action, '/alpha');
        await app.loadCustomizations('/beta');
        completed.resolve();
        await changing;
        assert.deepEqual(requests, ['/beta']);
        assert.deepEqual(app.state.customizations, beta);
    });
}

test('a late model-router save refresh preserves the selected workspace and its catalog', async (t) => {
    const saved = Promise.withResolvers();
    const alpha = { workspacePath: '/alpha', mcpServers: [{ name: 'alpha' }] };
    const beta = { workspacePath: '/beta', mcpServers: [{ name: 'beta' }] };
    const app = new AppController();
    const requests = [];
    const refreshes = [];
    app.set({
        workspaces: [{ path: '/alpha' }, { path: '/beta' }],
        customizationsWorkspacePath: '/alpha',
        customizations: alpha,
    });
    t.mock.method(app, 'loadModelRouters', async () => {});
    t.mock.getter(AppController.prototype, 'api', () => ({
        refreshWorkspace: async (path, options) => refreshes.push([path, options]),
        customizations: async (path) => {
            requests.push(path);
            if (path === '/alpha') throw new Error('Old workspace unavailable');

            return beta;
        },
    }));
    t.mock.method(app, 'fail', () => {});
    const refreshAfterSave = saved.promise.then(() => app.refreshWorkspaceCustomizations('/alpha', { force: false }));
    await app.loadCustomizations('/beta');
    saved.resolve();
    await refreshAfterSave;

    assert.deepEqual(refreshes, [['/alpha', { force: false }]]);
    assert.deepEqual(requests, ['/beta']);
    assert.equal(app.state.customizationsWorkspacePath, '/beta');
    assert.deepEqual(app.state.customizations, beta);
});

test('an MCP refresh already in flight cannot replace the catalog after a workspace switch', async (t) => {
    const delayed = Promise.withResolvers();
    const alpha = { workspacePath: '/alpha', mcpServers: [{ name: 'alpha' }] };
    const beta = { workspacePath: '/beta', mcpServers: [{ name: 'beta' }] };
    const app = new AppController();
    app.set({
        workspaces: [{ path: '/alpha' }, { path: '/beta' }],
        customizationsWorkspacePath: '/alpha',
        customizations: alpha,
    });
    t.mock.getter(AppController.prototype, 'api', () => ({
        customizations: (path) => (path === '/alpha' ? delayed.promise : Promise.resolve(beta)),
    }));
    const refreshing = app.refreshSelectedCustomizations('/alpha');
    await app.loadCustomizations('/beta');
    delayed.resolve(alpha);
    await refreshing;
    assert.deepEqual(app.state.customizations, beta);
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
