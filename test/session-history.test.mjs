import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createServer } from 'vite';
import { startRuntime } from './helpers/runtime.mjs';

const server = await createServer({ configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(() => server.close());
const { sessionGroups } = await server.ssrLoadModule('/src/renderer/lib/session-groups.ts');
const { AppController } = await server.ssrLoadModule('/src/renderer/state/controller.ts');

test('sidebar groups include closed folders and preserve filtering, archives, and session order', () => {
    const sessions = [
        { id: 'b-new', title: 'Review B', workspacePath: '/b', done: false },
        { id: 'quick', title: 'Review quick', done: false },
        { id: 'a', title: 'Implement A', workspacePath: '/a', done: false },
        { id: 'b-old', title: 'Review earlier', workspacePath: '/b', done: false },
        { id: 'done', title: 'Review archived', workspacePath: '/gone', done: true },
    ];
    const open = [{ path: '/a' }];
    const groups = sessionGroups(sessions, open, '');
    assert.deepEqual(
        groups.chats.map(({ id }) => id),
        ['quick'],
    );
    assert.deepEqual(
        groups.workspaces.map(({ path }) => path),
        ['/a', '/b'],
    );
    assert.equal(groups.workspaces[1].workspace, undefined);
    assert.deepEqual(
        groups.workspaces[1].sessions.map(({ id }) => id),
        ['b-new', 'b-old'],
    );
    assert.deepEqual(
        groups.done.map(({ id }) => id),
        ['done'],
    );
    const filtered = sessionGroups(sessions, open, ' REVIEW ');
    assert.deepEqual(filtered.workspaces[0].sessions, []);
    assert.deepEqual(
        filtered.workspaces[1].sessions.map(({ id }) => id),
        ['b-new', 'b-old'],
    );
    assert.deepEqual(sessionGroups([], [], ''), { chats: [], workspaces: [], done: [] });
});

test(
    'historical selection activates its original workspace instead of the current draft',
    { timeout: 10000 },
    async () => {
        const app = new AppController();
        const opened = Promise.withResolvers();
        const applied = Promise.withResolvers();
        const edits = [];
        const session = { id: 'saved', title: 'Saved A', workspacePath: '/a', done: false };
        const workspace = { path: '/a', controllerId: 'controller-a' };
        // Only HTTP methods are faked; production selection and store transitions run unchanged.
        Object.defineProperty(app, 'api', {
            value: {
                openWorkspace: async (path) => {
                    assert.equal(path, '/a');
                    return opened.promise;
                },
                models: async () => ({ models: [], modes: [] }),
                gitStatus: async () => null,
                sessionEdits: async (id, path) => {
                    assert.equal(id, 'saved');
                    assert.equal(path, '/a');
                    return edits;
                },
            },
        });
        app.set({ sessions: [session], draft: { workspacePath: '/b' }, customizationsWorkspacePath: '/a' });
        const unsubscribe = app.store.subscribe(() => {
            if (app.state.sessionEdits === edits) {
                applied.resolve();
            }
        });
        try {
            app.selectSession('saved');
            assert.equal(app.state.activeSessionId, 'saved');
            assert.deepEqual(app.state.workspaces, []);
            opened.resolve(workspace);
            await applied.promise;
            assert.deepEqual(app.state.workspaces, [workspace]);
            assert.equal(app.controllerFor('/a'), 'controller-a');
            assert.equal(app.state.activeSessionId, 'saved');
            assert.equal(app.state.sessions[0].workspacePath, '/a');
        } finally {
            unsubscribe();
        }
    },
);

test(
    'restart discovers two closed workspaces and quick chats without activating folders',
    { timeout: 60000 },
    async (t) => {
        const root = mkdtempSync(join(tmpdir(), 'htp-history-'));
        const data = join(root, 'data');
        const home = join(root, 'home');
        const a = join(root, 'a');
        const b = join(root, 'b');
        for (const path of [data, home, a, b]) {
            mkdirSync(path);
        }
        const env = { HTP_DATA_DIR: data, HOME: home, COPILOT_HOME: join(home, '.copilot') };
        let runtime;
        t.after(async () => {
            await runtime?.stop();
            rmSync(root, { recursive: true, force: true });
        });
        runtime = await startRuntime({ env });
        const created = [];
        for (const workspacePath of [a, b, undefined]) {
            if (workspacePath) {
                await runtime.call('POST', '/htp/workspaces/open', { path: workspacePath });
            }
            const session = await runtime.call('POST', '/htp/sessions', { workspacePath, modelId: 'mock/scripted' });
            assert.ok(session.id);
            created.push(session);
        }
        await runtime.call('POST', `/htp/sessions/${created[1].id}/done`, { workspacePath: b, done: true });
        await runtime.stop();
        runtime = undefined;
        // History remains discoverable even if its folder is no longer available.
        rmSync(b, { recursive: true });
        runtime = await startRuntime({ env });
        const history = await runtime.call('GET', '/htp/sessions?all=1');
        assert.deepEqual(new Set(history.map(({ id }) => id)), new Set(created.map(({ id }) => id)));
        assert.equal(history.find(({ id }) => id === created[0].id).workspacePath, a);
        assert.equal(history.find(({ id }) => id === created[1].id).workspacePath, b);
        assert.equal(history.find(({ id }) => id === created[1].id).done, true);
        assert.equal(history.find(({ id }) => id === created[2].id).workspacePath, undefined);
        assert.deepEqual((await runtime.call('GET', '/htp/bootstrap')).workspaces, []);
        assert.deepEqual(
            history.map(({ updatedAt }) => updatedAt),
            history
                .map(({ updatedAt }) => updatedAt)
                .toSorted()
                .reverse(),
        );

        const opened = await runtime.call('POST', '/htp/workspaces/open', { path: a });
        const resumed = await runtime.call(
            'POST',
            `/htp/sessions/${created[0].id}/resume?workspace=${encodeURIComponent(a)}`,
            {},
            { raw: true },
        );
        assert.equal(resumed.status, 200);
        const state = await runtime.client.getAgentController(opened.controllerId).session(created[0].id).state();
        assert.equal(state.resourceId, `ws:${a}`);
        const unavailable = await runtime.call('POST', '/htp/workspaces/open', { path: b }, { raw: true });
        assert.equal(unavailable.status, 500);
        assert.ok(unavailable.body.error);
        assert.ok((await runtime.call('GET', '/htp/sessions?all=1')).some(({ id }) => id === created[1].id));
    },
);
