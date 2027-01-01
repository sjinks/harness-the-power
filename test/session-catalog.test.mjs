import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

const server = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
});

after(() => server.close());
const { AppController } = await server.ssrLoadModule('/src/renderer/state/controller.ts');

const workspaceA = { path: '/a', controllerId: 'controller-a' };
const workspaceB = { path: '/b', controllerId: 'controller-b' };
const catalogA = { models: [{ id: 'model-a' }], modes: [{ id: 'agent-a' }], defaultModelId: 'model-a' };
const catalogB = { models: [{ id: 'model-b' }], modes: [{ id: 'agent-b' }], defaultModelId: 'model-b' };
const globalCatalog = {
    models: [{ id: 'global-model' }],
    modes: [{ id: 'global-agent' }],
    defaultModelId: 'global-model',
};

function fixture(overrides = {}) {
    const app = new AppController();
    // Fake HTTP boundaries only; selection, refresh, and request guards are production code.
    Object.defineProperty(app, 'api', {
        value: {
            openWorkspace: async () => workspaceA,
            models: async (path) => {
                if (path === '/a') {
                    return structuredClone(catalogA);
                }

                return structuredClone(path === '/b' ? catalogB : globalCatalog);
            },
            bootstrap: async () => ({ workspaces: app.state.workspaces }),
            customizations: async () => ({}),
            gitStatus: async () => null,
            sessionEdits: async () => [],
            modelRouters: async () => ({ routers: [] }),
            classifierModels: async () => ({ models: [] }),
            ...overrides,
        },
    });
    app.set({
        workspaces: [workspaceB],
        sessions: [{ id: 'saved-a', workspacePath: '/a' }, { id: 'quick' }],
        draft: { workspacePath: '/b' },
        ...catalogB,
    });

    return app;
}

function waitForCatalog(t, app, catalog) {
    const previousModes = app.state.modes;

    return new Promise((resolve) => {
        const unsubscribe = app.store.subscribe(() => {
            if (app.state.modes !== previousModes && app.state.modes[0]?.id === catalog.modes[0].id) {
                unsubscribe();
                resolve();
            }
        });

        t.after(unsubscribe);
    });
}

function assertCatalog(app, catalog) {
    assert.deepEqual(app.state.modes, catalog.modes);
    assert.deepEqual(app.state.models, catalog.models);
    assert.equal(app.state.defaultModelId, catalog.defaultModelId);
}

test('closed conversation loads its own agents and workspace refresh retains them', { timeout: 10000 }, async (t) => {
    const app = fixture();
    const loaded = waitForCatalog(t, app, catalogA);
    app.selectSession('saved-a');
    await loaded;
    assertCatalog(app, catalogA);
    assert.equal(app.state.draft.workspacePath, '/b');

    const refreshed = waitForCatalog(t, app, catalogA);
    await app.refreshWorkspaces();
    await refreshed;
    assertCatalog(app, catalogA);
});

test('quick chat loads global agents and returning to the draft restores its agents', { timeout: 10000 }, async (t) => {
    const app = fixture();
    const loaded = waitForCatalog(t, app, globalCatalog);
    app.selectSession('quick');
    await loaded;
    assertCatalog(app, globalCatalog);

    const restored = waitForCatalog(t, app, catalogB);
    app.selectSession();
    await restored;
    assertCatalog(app, catalogB);
});

for (const outcome of ['success', 'failure']) {
    test(
        `late draft catalog ${outcome} is ignored while a closed conversation opens`,
        { timeout: 10000 },
        async (t) => {
            const pendingCatalog = Promise.withResolvers();
            const opening = Promise.withResolvers();
            const app = fixture({
                openWorkspace: () => opening.promise,
                models: async (path) => (path === '/b' ? pendingCatalog.promise : catalogA),
            });
            const staleLoad = app.loadModels();
            app.selectSession('saved-a');
            assert.deepEqual(app.state.modes, []);

            if (outcome === 'success') {
                pendingCatalog.resolve(catalogB);
            } else {
                pendingCatalog.reject(new Error('Old workspace request failed'));
            }

            await staleLoad;
            assert.deepEqual(app.state.modes, []);
            assert.deepEqual(app.state.toasts, []);

            const loaded = waitForCatalog(t, app, catalogA);
            opening.resolve(workspaceA);
            await loaded;
            assertCatalog(app, catalogA);
        },
    );
}

test('model change events and draft edits retain the active conversation catalog', { timeout: 10000 }, async (t) => {
    // Draft persistence is a browser boundary, not part of catalog selection.
    const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { setItem() {} } });
    t.after(() => {
        if (previousStorage) {
            Object.defineProperty(globalThis, 'localStorage', previousStorage);
        } else {
            Reflect.deleteProperty(globalThis, 'localStorage');
        }
    });
    const app = fixture();
    const loaded = waitForCatalog(t, app, catalogA);
    app.selectSession('saved-a');
    await loaded;

    const refreshed = waitForCatalog(t, app, catalogA);
    app.handleEvent({ type: 'models-changed' });
    await refreshed;
    assertCatalog(app, catalogA);

    const afterDraftEdit = waitForCatalog(t, app, catalogA);
    app.updateDraft({ workspacePath: undefined });
    await afterDraftEdit;
    assertCatalog(app, catalogA);
});

for (const [name, workspacePath, expectedCatalog] of [
    ['draft workspace', '/b', catalogB],
    ['quick chat', undefined, globalCatalog],
]) {
    test(`creating a ${name} conversation replaces the previous catalog`, { timeout: 10000 }, async (t) => {
        const pendingCatalog = Promise.withResolvers();
        const created = { id: 'created', workspacePath };
        const app = fixture({
            createSession: async (request) => {
                assert.equal(request.workspacePath, workspacePath);

                return created;
            },
            models: async (path) => {
                if (path === workspacePath) {
                    return pendingCatalog.promise;
                }

                if (path === '/a') {
                    return catalogA;
                }

                return path === '/b' ? catalogB : globalCatalog;
            },
        });
        const initial = waitForCatalog(t, app, catalogA);
        app.selectSession('saved-a');
        await initial;

        const loaded = waitForCatalog(t, app, expectedCatalog);
        assert.equal(await app.newSession({ workspacePath }), created);
        assert.equal(app.state.activeSessionId, 'created');
        assert.deepEqual(app.state.models, []);
        assert.deepEqual(app.state.modes, []);
        assert.equal(app.state.defaultModelId, undefined);
        pendingCatalog.resolve(expectedCatalog);
        await loaded;
        assertCatalog(app, expectedCatalog);
    });
}

for (const removal of ['delete', 'refresh']) {
    test(`${removal} of the active conversation restores the draft catalog`, { timeout: 10000 }, async (t) => {
        const pendingCatalog = Promise.withResolvers();
        const app = fixture({
            deleteSession: async (id, path) => {
                assert.equal(id, 'saved-a');
                assert.equal(path, '/a');
            },
            sessions: async () => [{ id: 'quick' }],
            models: async (path) => {
                if (path === '/b') {
                    return pendingCatalog.promise;
                }

                return path === '/a' ? catalogA : globalCatalog;
            },
        });
        const initial = waitForCatalog(t, app, catalogA);
        app.selectSession('saved-a');
        await initial;

        const loaded = waitForCatalog(t, app, catalogB);

        if (removal === 'delete') {
            await app.deleteSession('saved-a');
        } else {
            await app.refreshSessions();
        }

        assert.equal(app.state.activeSessionId, undefined);
        assert.deepEqual(app.state.models, []);
        assert.deepEqual(app.state.modes, []);
        assert.equal(app.state.defaultModelId, undefined);
        pendingCatalog.resolve(catalogB);
        await loaded;
        assertCatalog(app, catalogB);
    });
}

test('deleting another conversation preserves the active catalog', { timeout: 10000 }, async (t) => {
    const app = fixture({
        deleteSession: async () => undefined,
        sessions: async () => [{ id: 'saved-a', workspacePath: '/a' }],
    });
    const initial = waitForCatalog(t, app, catalogA);
    app.selectSession('saved-a');
    await initial;
    await app.deleteSession('quick');
    assert.equal(app.state.activeSessionId, 'saved-a');
    assertCatalog(app, catalogA);
});
