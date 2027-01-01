import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { WorkspaceModelCatalog } from '../dist/runtime/workspace/model-catalog.js';

const model = (id, hasApiKey = true) => ({
    id,
    provider: id.split('/')[0],
    modelName: id.split('/').at(-1),
    hasApiKey,
    apiKeyEnvVar: 'FIXTURE_KEY',
    releaseDate: '2025-01-01',
});

function fixture() {
    let source;
    let defaultId;
    const counts = {};
    const applied = [];
    const warnings = [];
    const catalog = new WorkspaceModelCatalog({
        source: () => source,
        applyDefaultModel: (id) => applied.push(id),
        settings: { get: () => ({ defaultModelId: defaultId }) },
        modelUsage: {
            counts,
            track: (id) => {
                counts[id] = (counts[id] ?? 0) + 1;
            },
        },
        modelDisplayName: (id) => 'Display ' + id,
        log: { warn: (message) => warnings.push(message) },
    });

    return {
        catalog,
        counts,
        applied,
        warnings,
        setSource: (next) => {
            source = next;
        },
        setDefault: (next) => {
            defaultId = next;
        },
    };
}

test('catalog discovery starts on first available controller, shares the load and returns current results on timeout', async () => {
    const f = fixture();

    assert.deepEqual(await f.catalog.models(), []);
    assert.equal(f.catalog.hasLoad, false);
    const pending = Promise.withResolvers();
    let loads = 0;

    f.setSource({
        listAvailableModels: () => {
            loads++;

            return pending.promise;
        },
        invalidateAvailableModelsCache: assert.fail,
    });
    f.catalog.start();
    assert.equal(f.catalog.hasLoad, true);
    assert.deepEqual(await f.catalog.models({ timeoutMs: 0 }), []);
    const first = f.catalog.models();
    const second = f.catalog.models();

    assert.equal(loads, 1);
    pending.resolve([model('ollama/local')]);
    const [a, b] = await Promise.all([first, second]);

    assert.deepEqual(a, b);
    assert.equal(a[0].id, 'ollama/local');
    assert.equal(a[0].displayName, 'Display ollama/local');
    assert.equal(f.catalog.defaultModel(), 'ollama/local');
});

test('a stale discovery cannot overwrite a newer explicit refresh', async () => {
    const f = fixture();
    const older = Promise.withResolvers();
    const newer = Promise.withResolvers();
    let invalidations = 0;
    let loads = 0;

    f.setSource({
        listAvailableModels: () => (++loads === 1 ? older.promise : newer.promise),
        invalidateAvailableModelsCache: () => {
            invalidations++;
        },
    });
    const first = f.catalog.models();
    const refreshed = f.catalog.models({ refresh: true });

    assert.equal(invalidations, 1);
    newer.resolve([model('ollama/new')]);
    assert.deepEqual(
        (await refreshed).map(({ id }) => id),
        ['ollama/new'],
    );
    older.resolve([model('ollama/stale')]);
    assert.deepEqual(
        (await first).map(({ id }) => id),
        ['ollama/new'],
    );
    assert.equal(f.catalog.defaultModel(), 'ollama/new');
    assert.equal(loads, 2);
});

test('failed discovery keeps the known catalog and can retry; explicit selection preserves API-key and default rules', async () => {
    const f = fixture();
    let reject = false;
    let calls = 0;

    f.setSource({
        invalidateAvailableModelsCache: () => undefined,
        listAvailableModels: async () => {
            calls++;
            if (reject) throw new Error('fixture discovery failure');

            return [model('ollama/local'), model('openai/remote'), model('openai/locked', false)];
        },
    });
    await f.catalog.models();
    reject = true;
    assert.equal((await f.catalog.models({ refresh: true })).length, 3);
    assert.equal(f.catalog.hasLoad, false);
    assert.deepEqual(f.warnings, ['Could not load the model catalog']);
    reject = false;
    await f.catalog.models();
    assert.equal(calls, 3);
    assert.equal(f.catalog.defaultModel(), 'ollama/local');
    assert.equal(f.catalog.resolveModelReference(' REMOTE '), 'openai/remote');
    assert.equal(f.catalog.resolveModelReference('locked'), undefined);
    assert.throws(() => f.catalog.sessionModel('openai/locked'), /No API key/);
    assert.throws(() => f.catalog.sessionModel('unknown'), /not available/);
    assert.equal(f.catalog.sessionModel('ollama/newly-pulled'), 'ollama/newly-pulled');
    f.catalog.trackModelSelection('openai/remote');
    assert.equal(f.counts['openai/remote'], 1);
    assert.equal(f.catalog.defaultModel(), 'openai/remote');
    f.setDefault('ollama/local');
    await f.catalog.models();
    assert.equal(f.applied.at(-1), 'ollama/local');
});

test('a failed older load cannot discard a newer in-flight discovery', async () => {
    const f = fixture();
    const older = Promise.withResolvers();
    const newer = Promise.withResolvers();
    let calls = 0;

    f.setSource({
        invalidateAvailableModelsCache: () => undefined,
        listAvailableModels: () => (++calls === 1 ? older.promise : newer.promise),
    });
    const first = f.catalog.models();
    const refreshed = f.catalog.models({ refresh: true });

    older.reject(new Error('stale failure'));
    await first;
    assert.equal(f.catalog.hasLoad, true);
    const third = f.catalog.models();

    assert.equal(calls, 2);
    newer.resolve([model('ollama/new')]);
    assert.deepEqual(await third, await refreshed);
    assert.equal(f.catalog.defaultModel(), 'ollama/new');
});

test('tool listing waits at most eight seconds for pending discovery', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture();
    const pending = Promise.withResolvers();
    f.setSource({
        listAvailableModels: () => pending.promise,
        invalidateAvailableModelsCache: assert.fail,
    });
    let finished = false;
    const listing = f.catalog.waitForToolListing().then(() => {
        finished = true;
    });

    t.mock.timers.tick(7999);
    await setImmediate();
    assert.equal(finished, false);

    t.mock.timers.tick(1);
    await listing;
    assert.equal(finished, true);

    pending.resolve([model('ollama/local')]);
    assert.equal((await f.catalog.models())[0].id, 'ollama/local');
});

test('tool listing does not wait when no controller is available', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture();

    await f.catalog.waitForToolListing();
    assert.equal(f.catalog.hasLoad, false);
});

test('tool listing tolerates rejected discovery and permits retry', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture();
    const pending = Promise.withResolvers();
    f.setSource({
        listAvailableModels: () => pending.promise,
        invalidateAvailableModelsCache: assert.fail,
    });
    const listing = f.catalog.waitForToolListing();

    pending.reject(new Error('fixture discovery failure'));
    await listing;
    assert.equal(f.catalog.hasLoad, false);
    assert.deepEqual(f.warnings, ['Could not load the model catalog']);

    f.setSource({
        listAvailableModels: async () => [model('ollama/local')],
        invalidateAvailableModelsCache: assert.fail,
    });
    await f.catalog.waitForToolListing();
    assert.equal(f.catalog.resolveModelReference('ollama/local'), 'ollama/local');
});
