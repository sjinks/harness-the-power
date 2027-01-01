import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createServer } from 'vite';
import { startRuntime } from './helpers/runtime.mjs';

const server = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
});

after(() => server.close());
const { AppController } = await server.ssrLoadModule('/src/renderer/state/controller.ts');

test('draft picks refresh picker totals and a rejected pick leaves the draft unchanged', async (t) => {
    const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { setItem() {} } });
    t.after(() => {
        if (storage) {
            Object.defineProperty(globalThis, 'localStorage', storage);
        } else {
            delete globalThis.localStorage;
        }
    });
    const app = new AppController();
    const selected = { kind: 'model', modelId: 'mock/alternate' };
    const models = [{ id: 'mock/alternate', useCount: 2 }];
    // Fake HTTP and browser storage only; exercise production draft and picker state updates.
    Object.defineProperty(app, 'api', {
        value: {
            recordModelSelection: async (modelId) => {
                if (modelId === 'invalid/model') {
                    throw new Error('Unknown model');
                }
            },
            models: async () => ({ models, modes: [], defaultModelId: 'mock/scripted' }),
        },
    });
    await app.selectDraftModel(selected);
    assert.deepEqual(app.state.draft.selection, selected);
    assert.equal(app.state.draft.modelId, 'mock/alternate');
    assert.deepEqual(app.state.models, [{ id: 'mock/alternate', useCount: 2 }]);
    await assert.rejects(app.selectDraftModel({ kind: 'model', modelId: 'invalid/model' }), /Unknown model/);
    assert.deepEqual(app.state.draft.selection, selected);
    assert.deepEqual(app.state.models, [{ id: 'mock/alternate', useCount: 2 }]);
});

// No inference or provider calls: the real HTTP/controller paths use the configured mock catalog.
test(
    'model selection totals reflect explicit picks immediately and survive restart without double counting',
    { timeout: 60000 },
    async (t) => {
        const root = mkdtempSync(join(tmpdir(), 'htp-selections-'));
        const data = join(root, 'data');
        const home = join(root, 'home');
        mkdirSync(data);
        mkdirSync(home);
        const env = { HTP_DATA_DIR: data, HOME: home, COPILOT_HOME: join(home, '.copilot') };
        let runtime;
        t.after(async () => {
            await runtime?.stop();
            rmSync(root, { recursive: true, force: true });
        });
        runtime = await startRuntime({ env });

        const counts = async () => {
            const { models } = await runtime.call('GET', '/htp/models');

            return ['mock/scripted', 'mock/alternate'].map((id) => models.find((model) => model.id === id).useCount);
        };

        assert.deepEqual(await counts(), [0, 0]);

        for (let pick = 0; pick < 2; pick++) {
            const response = await runtime.call(
                'POST',
                '/htp/models/selections',
                { modelId: 'mock/alternate' },
                { raw: true },
            );

            assert.equal(response.status, 200);
        }

        assert.deepEqual(await counts(), [0, 2], 'draft reselects count before a chat exists');
        const session = await runtime.call('POST', '/htp/sessions', { modelId: 'mock/alternate' });
        assert.ok(session.id);
        assert.deepEqual(await counts(), [0, 2], 'creation does not count the draft choice again');
        const select = (modelId, implicit) =>
            runtime.call(
                'PUT',
                `/htp/sessions/${session.id}/selection`,
                {
                    selection: { kind: 'model', modelId },
                    implicit,
                },
                { raw: true },
            );

        assert.equal((await select('mock/alternate')).status, 200);
        assert.deepEqual(await counts(), [0, 3], 'same-model explicit picks count');
        assert.equal((await select('mock/scripted')).status, 200);
        assert.deepEqual(await counts(), [1, 3], 'accepted switches update cached catalog responses');
        assert.equal((await select('mock/alternate', true)).status, 200);
        assert.deepEqual(await counts(), [1, 3], 'implicit adoption adds no pick');
        const implicitSession = await runtime.call('POST', '/htp/sessions', {});
        assert.ok(implicitSession.id);
        const adopted = await runtime.call(
            'PUT',
            `/htp/sessions/${implicitSession.id}/selection`,
            {
                selection: { kind: 'model', modelId: 'mock/alternate' },
                implicit: true,
            },
            { raw: true },
        );

        assert.equal(adopted.status, 200);
        assert.deepEqual(await counts(), [1, 3], 'automatic adoption switches without adding selections');
        // The SDK model endpoint is an explicit user/API action and is intercepted by the harness.
        await runtime.client.getAgentController('quick').session(session.id).switchModel('mock/alternate');
        assert.deepEqual(await counts(), [1, 4]);

        for (const modelId of ['', 42, 'not-a-model']) {
            const rejected = await runtime.call('POST', '/htp/models/selections', { modelId }, { raw: true });
            assert.equal(rejected.status, 400);
        }

        assert.equal((await select('not-a-model')).status, 400);
        assert.deepEqual(await counts(), [1, 4], 'rejected choices do not change totals');
        assert.deepEqual(JSON.parse(readFileSync(join(data, 'model-usage.json'), 'utf8')), {
            'mock/alternate': 4,
            'mock/scripted': 1,
        });
        await runtime.stop();
        runtime = undefined;
        runtime = await startRuntime({ env });
        assert.deepEqual(await counts(), [1, 4]);
        await runtime.call('POST', `/htp/sessions/${session.id}/resume`, {});
        assert.deepEqual(await counts(), [1, 4], 'restoring a saved chat does not inflate totals');
    },
);

test(
    'non-mock fallback defaults follow live selections but never override a saved default',
    { timeout: 60000 },
    async (t) => {
        const root = mkdtempSync(join(tmpdir(), 'htp-selection-default-'));
        const data = join(root, 'data');
        const home = join(root, 'home');
        mkdirSync(data);
        mkdirSync(home);
        const first = 'ollama/alpha:latest';
        const second = 'ollama/beta:latest';
        writeFileSync(join(data, 'model-usage.json'), JSON.stringify({ [first]: 2, [second]: 1 }));

        // Only Ollama's discovery endpoint is faked. The real runtime, catalog cache,
        // usage store, default selector, and session creation run without inference.
        const ollama = createHttpServer((request, response) => {
            if (request.url === '/api/tags') {
                response.setHeader('Content-Type', 'application/json');
                response.end(JSON.stringify({ models: [{ name: 'alpha:latest' }, { name: 'beta:latest' }] }));
            } else {
                response.writeHead(404);
                response.end();
            }
        });
        let runtime;
        t.after(async () => {
            await runtime?.stop();
            await new Promise((resolve) => ollama.close(resolve));
            rmSync(root, { recursive: true, force: true });
        });
        await new Promise((resolve) => ollama.listen(0, '127.0.0.1', resolve));
        runtime = await startRuntime({
            env: {
                HTP_DATA_DIR: data,
                HOME: home,
                COPILOT_HOME: join(home, '.copilot'),
                HTP_MOCK_MODEL: '0',
                OLLAMA_HOST: `http://127.0.0.1:${ollama.address().port}`,
            },
        });
        const initial = await runtime.call('GET', '/htp/models');
        assert.equal(initial.defaultModelId, first);
        assert.equal(
            initial.models.some(({ id }) => id.startsWith('mock/')),
            false,
        );
        const existing = await runtime.call('POST', '/htp/sessions', {});
        assert.equal(existing.modelId, first);

        for (const expectedDefault of [first, second]) {
            await runtime.call('POST', '/htp/models/selections', { modelId: second });
            const catalog = await runtime.call('GET', '/htp/models');
            assert.equal(catalog.defaultModelId, expectedDefault);
        }

        const current = await runtime.call('GET', '/htp/models');
        assert.deepEqual(
            [first, second].map((id) => current.models.find((model) => model.id === id).useCount),
            [2, 3],
        );
        const next = await runtime.call('POST', '/htp/sessions', {});
        assert.equal(next.modelId, second, 'new sessions follow the new selection-count leader');
        await runtime.call('POST', `/htp/sessions/${existing.id}/resume`, {});
        const restored = await runtime.call('GET', `/htp/sessions/${existing.id}`);
        assert.equal(restored.modelId, first, 'changing the fallback does not switch existing sessions');

        await runtime.call('PUT', '/htp/settings', { defaultModelId: first });
        await runtime.call('POST', '/htp/models/selections', { modelId: second });
        const pinned = await runtime.call('GET', '/htp/models');
        assert.equal(pinned.defaultModelId, first, 'an explicit saved default outranks selection totals');
        const pinnedSession = await runtime.call('POST', '/htp/sessions', {});
        assert.equal(pinnedSession.modelId, first);
    },
);
