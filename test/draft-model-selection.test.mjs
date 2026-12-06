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

function fixture(t, overrides = {}) {
    const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: { getItem: () => null, setItem() {} },
    });
    t.after(() => {
        if (storage) {
            Object.defineProperty(globalThis, 'localStorage', storage);
        } else {
            Reflect.deleteProperty(globalThis, 'localStorage');
        }
    });
    const app = new AppController();
    // Fake HTTP and browser persistence, not draft transitions or catalog ownership.
    Object.defineProperty(app, 'api', {
        value: {
            recordModelSelection: async () => undefined,
            models: async () => ({ models: [], modes: [] }),
            ...overrides,
        },
    });
    return app;
}

for (const workspacePath of ['/a', undefined]) {
    test(
        `count refresh keeps the active chat agents and restores draft ${workspacePath ?? 'quick chat'} agents on return`,
        { timeout: 10000 },
        async (t) => {
            const expectedModes = [{ id: workspacePath ? 'agent-a' : 'global-agent' }];
            const models = [{ id: 'model-b', useCount: 3 }];
            const app = fixture(t, {
                models: async (path) => {
                    if (path === '/a') {
                        return { models, modes: [{ id: 'agent-a' }] };
                    }
                    if (path === '/b') {
                        return { models, modes: [{ id: 'agent-b' }] };
                    }
                    return { models, modes: [{ id: 'global-agent' }] };
                },
            });
            app.set({
                workspaces: [{ path: '/a' }, { path: '/b' }],
                sessions: [{ id: 'chat-b', workspacePath: '/b' }],
                activeSessionId: 'chat-b',
                draft: { workspacePath },
                modes: expectedModes,
            });
            await app.loadModels();
            assert.deepEqual(app.state.models, models);
            assert.deepEqual(app.state.modes, [{ id: 'agent-b' }]);
            app.selectSession();
            await app.loadModels();
            assert.equal(app.state.activeSessionId, undefined);
            assert.equal(app.state.draft.workspacePath, workspacePath);
            assert.deepEqual(app.state.modes, expectedModes);
        },
    );
}

for (const latest of [
    { kind: 'model', modelId: 'provider/newer' },
    { kind: 'router', routerId: 'newer-router' },
]) {
    test(`a newer ${latest.kind} choice survives an older model response`, { timeout: 10000 }, async (t) => {
        const olderRequest = Promise.withResolvers();
        const newerRequest = Promise.withResolvers();
        const app = fixture(t, {
            recordModelSelection: (id) => (id === 'provider/older' ? olderRequest.promise : newerRequest.promise),
        });
        app.set({ sessions: [{ id: 'existing' }] });
        const older = app.selectDraftModel({ kind: 'model', modelId: 'provider/older' });
        // Navigation remounts Composer, but must not reset selection ordering in the controller.
        app.selectSession('existing');
        app.selectSession();
        const newer = app.selectDraftModel(latest);
        newerRequest.resolve();
        await newer;
        olderRequest.resolve();
        await older;
        assert.deepEqual(app.state.draft.selection, latest);
        assert.equal(app.state.draft.modelId, latest.kind === 'model' ? 'provider/newer' : undefined);
    });
}

test(
    'a rejected newer choice does not allow an older pending choice to replace the draft',
    { timeout: 10000 },
    async (t) => {
        const olderRequest = Promise.withResolvers();
        const newerRequest = Promise.withResolvers();
        const app = fixture(t, {
            recordModelSelection: (id) => (id === 'provider/older' ? olderRequest.promise : newerRequest.promise),
        });
        const initial = { kind: 'model', modelId: 'provider/initial' };
        app.set({ draft: { selection: initial, modelId: initial.modelId } });
        const older = app.selectDraftModel({ kind: 'model', modelId: 'provider/older' });
        const newer = app.selectDraftModel({ kind: 'model', modelId: 'provider/newer' });
        const rejected = assert.rejects(newer, /Selection rejected/);
        newerRequest.reject(new Error('Selection rejected'));
        await rejected;
        olderRequest.resolve();
        await older;
        assert.deepEqual(app.state.draft.selection, initial);
        assert.equal(app.state.draft.modelId, 'provider/initial');
    },
);
