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

function fixture(t, overrides = {}, savedDraft) {
    const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: {
            getItem: (key) => (key === 'htp.draft' && savedDraft ? JSON.stringify(savedDraft) : null),
            setItem() {},
        },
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
            createSession: async (options) => ({ id: 'created', ...options }),
            gitStatus: async () => null,
            sessionEdits: async () => [],
            customizations: async () => ({}),
            ...overrides,
        },
    });

    return app;
}

test('a legacy saved draft restores the workspace and starts with the runtime defaults', async (t) => {
    const selected = { kind: 'model', modelId: 'provider/luna' };
    const app = fixture(t, {}, { workspacePath: '/a', modeId: 'ask', modelId: selected.modelId, selection: selected });
    app.set({ workspaces: [{ path: '/a' }] });
    const session = await app.newSession();
    assert.equal(session.workspacePath, '/a');
    assert.equal(session.modeId, undefined, 'the runtime chooses the default agent');
    assert.equal(session.modelId, undefined, 'the runtime chooses the configured model');
    assert.equal(session.selection, undefined);
});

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

for (const { entry, workspacePath } of [
    { entry: 'menu', workspacePath: '/a' },
    { entry: 'workspace', workspacePath: '/b' },
    { entry: 'quick chat', workspacePath: undefined },
]) {
    test(`session creation through ${entry} waits for the pending draft choice`, { timeout: 10000 }, async (t) => {
        const request = Promise.withResolvers();
        const created = [];
        const app = fixture(t, {
            recordModelSelection: () => request.promise,
            createSession: async (options) => {
                created.push(options);

                return { id: 'created', ...options };
            },
        });

        app.set({
            workspaces: [{ path: '/a' }, { path: '/b' }],
            draft: { workspacePath: '/a', selection: { kind: 'model', modelId: 'provider/old' } },
        });
        const selected = { kind: 'model', modelId: 'provider/new' };
        const picking = app.selectDraftModel(selected);
        const creating = entry === 'menu' ? app.menuAction('new-session') : app.newSession({ workspacePath });
        assert.deepEqual(created, [], 'no session is submitted before the choice is accepted');
        request.resolve();
        await Promise.all([picking, creating]);
        assert.equal(created.length, 1);
        assert.deepEqual(created[0].selection, selected);
        assert.equal(created[0].modelId, 'provider/new');
        assert.equal(created[0].workspacePath, workspacePath);
        assert.equal(app.state.sessions[0].modelId, 'provider/new');
    });
}

test('creation follows a newer choice while an older selection is pending', { timeout: 10000 }, async (t) => {
    const olderRequest = Promise.withResolvers();
    const newerRequest = Promise.withResolvers();
    const app = fixture(t, {
        recordModelSelection: (id) => (id === 'provider/older' ? olderRequest.promise : newerRequest.promise),
    });
    const older = app.selectDraftModel({ kind: 'model', modelId: 'provider/older' });
    const creating = app.newSession();
    const selected = { kind: 'model', modelId: 'provider/newer' };
    const newer = app.selectDraftModel(selected);
    const rejected = assert.rejects(older, /Older choice rejected/);
    olderRequest.reject(new Error('Older choice rejected'));
    await rejected;
    newerRequest.resolve();
    await newer;
    const session = await creating;
    assert.deepEqual(session.selection, selected);
    assert.equal(session.modelId, 'provider/newer');
});

for (const selection of [
    { kind: 'model', modelId: 'provider/newer' },
    { kind: 'router', routerId: 'newer-router' },
]) {
    test(
        `an accepted newer ${selection.kind} releases creation before the old request settles`,
        { timeout: 10000 },
        async (t) => {
            const olderRequest = Promise.withResolvers();
            const newerRequest = Promise.withResolvers();
            const app = fixture(t, {
                recordModelSelection: (id) => (id === 'provider/older' ? olderRequest.promise : newerRequest.promise),
            });
            const older = app.selectDraftModel({ kind: 'model', modelId: 'provider/older' });
            t.after(async () => {
                olderRequest.resolve();
                await older;
            });
            const creating = app.newSession();
            const newer = app.selectDraftModel(selection);
            app.updateDraft({ modeId: 'ask' });
            newerRequest.resolve();
            await newer;
            const session = await creating;
            assert.deepEqual(session.selection, selection);
            assert.equal(session.modeId, 'ask');
            assert.equal(session.modelId, selection.kind === 'model' ? 'provider/newer' : undefined);
            olderRequest.resolve();
            await older;
            const next = await app.newSession();
            assert.equal(next.selection, undefined);
            assert.equal(next.modelId, undefined);
            assert.equal(next.modeId, undefined);
        },
    );
}

test(
    'a newer rejection reaches every creation waiter even when the old request settles later',
    { timeout: 10000 },
    async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const olderRequest = Promise.withResolvers();
        const newerRequest = Promise.withResolvers();
        const initial = { kind: 'model', modelId: 'provider/initial' };
        const app = fixture(t, {
            recordModelSelection: (id) => (id === 'provider/older' ? olderRequest.promise : newerRequest.promise),
        });

        app.set({ draft: { selection: initial, modelId: initial.modelId } });
        const older = app.selectDraftModel({ kind: 'model', modelId: 'provider/older' });
        const creating = [app.newSession(), app.newSession()];
        const newer = app.selectDraftModel({ kind: 'model', modelId: 'provider/newer' });
        const rejected = assert.rejects(newer, /Newer choice rejected/);
        newerRequest.reject(new Error('Newer choice rejected'));
        await rejected;
        olderRequest.resolve();
        await older;
        assert.deepEqual(await Promise.all(creating), [undefined, undefined]);
        assert.deepEqual(app.state.sessions, []);
        assert.deepEqual(app.state.draft.selection, initial);
        assert.equal(app.state.toasts.length, 2);
        assert.ok(app.state.toasts.every((toast) => toast.detail.includes('Newer choice rejected')));
        assert.deepEqual((await app.newSession()).selection, initial);
    },
);

test(
    'a rejected pending choice cancels waiting creation but does not block later creation',
    { timeout: 10000 },
    async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const request = Promise.withResolvers();
        const initial = { kind: 'model', modelId: 'provider/initial' };
        const app = fixture(t, { recordModelSelection: () => request.promise });
        app.set({ draft: { selection: initial, modelId: initial.modelId } });
        const picking = app.selectDraftModel({ kind: 'model', modelId: 'provider/rejected' });
        const rejected = assert.rejects(picking, /Selection rejected/);
        const creating = app.newSession();
        request.reject(new Error('Selection rejected'));
        await rejected;
        assert.equal(await creating, undefined);
        assert.deepEqual(app.state.sessions, []);
        assert.match(app.state.toasts.at(-1).detail, /Selection rejected/);
        assert.deepEqual(app.state.draft.selection, initial);
        const later = await app.newSession();
        assert.deepEqual(later.selection, initial);
        assert.equal(later.modelId, 'provider/initial');
    },
);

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
