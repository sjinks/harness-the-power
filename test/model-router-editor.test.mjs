import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { dump, load } from 'js-yaml';
import { saveModelRouter } from '../dist/runtime/model-router-editor.js';
import { discoverModelRouters } from '../dist/runtime/customizations/model-routers.js';
import { startRuntime } from './helpers/runtime.mjs';

const document = {
    version: 1,
    'display-name': 'Personal routing',
    description: 'An editable router',
    switching: 'fixed',
    guidance: 'Prefer a suitable route.',
    routes: [
        {
            name: 'implementation',
            model: ['mock/scripted', 'mock/alternate'],
            effort: 'high',
            when: 'Implementation tasks',
            examples: ['Change a module.', 'Fix a regression.'],
            guidance: 'Verify the changes.',
        },
        { name: 'quick', model: 'mock/scripted', when: 'Simple questions' },
    ],
};

async function fixture(t) {
    const home = await mkdtemp(join(tmpdir(), 'htp-router-editor-'));
    const copilotHome = join(home, '.copilot');
    t.after(() => rm(home, { recursive: true, force: true }));
    return { home, copilotHome };
}

test('create writes every schema field to the personal directory and discovery immediately sees ordered routes', async (t) => {
    const paths = await fixture(t);
    const file = saveModelRouter(paths, { name: 'daily', document });
    assert.equal(file, join(paths.home, '.agents/model-routers/daily.model-router.yaml'));
    assert.deepEqual(load(await readFile(file, 'utf8')), document);
    const discovered = discoverModelRouters(paths);
    assert.deepEqual(discovered.diagnostics, []);
    assert.equal(discovered.routers[0].id, 'router:daily');
    assert.deepEqual(
        discovered.routers[0].routes.map((route) => route.name),
        ['implementation', 'quick'],
    );
    assert.deepEqual(discovered.routers[0].routes[0].models, ['mock/scripted', 'mock/alternate']);
});

test('editing either personal directory accepts normalized single models and rejects stale documents without writes', async (t) => {
    const paths = await fixture(t);
    for (const directory of [join(paths.home, '.agents/model-routers'), join(paths.copilotHome, 'model-routers')]) {
        await mkdir(directory, { recursive: true });
        const file = join(directory, 'editable.model-router.yaml');
        await writeFile(file, dump(document));
        const expected = structuredClone(document);
        expected.routes[1].model = ['mock/scripted'];
        const updated = { ...document, 'display-name': 'Updated', routes: [...document.routes].reverse() };
        saveModelRouter(paths, { path: file, expected, document: updated });
        const saved = await readFile(file, 'utf8');
        assert.deepEqual(load(saved), updated);
        assert.throws(() => saveModelRouter(paths, { path: file, expected, document }), { status: 409 });
        assert.equal(await readFile(file, 'utf8'), saved);
    }
});

test('creation rejects duplicate identities in either source, including invalid and differently-cased files', async (t) => {
    const paths = await fixture(t);
    const directory = join(paths.copilotHome, 'model-routers');
    await mkdir(directory, { recursive: true });
    const file = join(directory, 'DAILY.model-router.yaml');
    await writeFile(file, 'invalid: document');
    assert.throws(() => saveModelRouter(paths, { name: 'daily', document }), { status: 409 });
    assert.equal(await readFile(file, 'utf8'), 'invalid: document');
    assert.equal(existsSync(join(paths.home, '.agents/model-routers/daily.model-router.yaml')), false);
});

test('validation rejects invalid routes and destinations before changing files', async (t) => {
    const paths = await fixture(t);
    const file = saveModelRouter(paths, { name: 'valid', document });
    const before = await readFile(file, 'utf8');
    for (const invalid of [
        { ...document, switching: 'automatic' },
        { ...document, routes: [] },
        { ...document, routes: [document.routes[0], document.routes[0]] },
        { ...document, routes: [{ name: 'only', model: 'router:other' }] },
        { ...document, routes: [{ name: 'only', model: 'not-a-provider-model' }] },
        { ...document, routes: [{ name: 'first', model: 'mock/scripted' }, document.routes[1]] },
    ]) {
        assert.throws(() => saveModelRouter(paths, { path: file, expected: document, document: invalid }), {
            status: 400,
        });
        assert.equal(await readFile(file, 'utf8'), before);
    }
    for (const name of ['../escape', '', '/absolute', 'bad/name']) {
        assert.throws(() => saveModelRouter(paths, { name, document }), { status: 400 });
    }
    const outside = join(paths.home, 'workspace.model-router.yaml');
    await writeFile(outside, dump(document));
    assert.throws(() => saveModelRouter(paths, { path: outside, expected: document, document }), { status: 403 });
    assert.deepEqual(load(await readFile(outside, 'utf8')), document);
    const linked = join(paths.home, '.agents/model-routers/linked.model-router.yaml');
    await symlink(outside, linked);
    assert.throws(() => saveModelRouter(paths, { path: linked, expected: document, document }), { status: 409 });
    assert.deepEqual(load(await readFile(outside, 'utf8')), document);
});

test('management API creates and updates discoverable routers while reporting catalog diagnostics', async (t) => {
    let runtime;
    t.after(() => runtime?.stop());
    const paths = await fixture(t);
    runtime = await startRuntime({ env: { HOME: paths.home, COPILOT_HOME: paths.copilotHome } });
    const initial = {
        version: 1,
        'display-name': 'API router',
        switching: 'fixed',
        routes: [{ name: 'main', model: ['mock/missing', 'mock/scripted'] }],
    };
    const created = await runtime.call(
        'POST',
        '/htp/model-routers',
        { name: 'api-router', document: initial },
        { raw: true },
    );
    assert.equal(created.status, 200);
    const first = await runtime.call('GET', '/htp/model-routers');
    assert.equal(first.routers[0].displayName, 'API router');
    assert.ok(first.issues.some((issue) => issue.modelId === 'mock/missing'));
    const updated = { ...initial, 'display-name': 'Renamed router' };
    const saved = await runtime.call(
        'POST',
        '/htp/model-routers',
        { path: created.body.path, expected: initial, document: updated },
        { raw: true },
    );
    assert.equal(saved.status, 200);
    const refreshed = await runtime.call('GET', '/htp/model-routers');
    assert.equal(refreshed.routers[0].displayName, 'Renamed router');
    const conflict = await runtime.call(
        'POST',
        '/htp/model-routers',
        { path: created.body.path, expected: initial, document: initial },
        { raw: true },
    );
    assert.equal(conflict.status, 409);
    assert.match(conflict.body.error, /changed since it was opened/);
});
