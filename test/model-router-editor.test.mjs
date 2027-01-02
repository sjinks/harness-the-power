import assert from 'node:assert/strict';
import fs, { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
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

for (const redirected of ['.agents', '.agents/model-routers', '.copilot', '.copilot/model-routers']) {
    test(`personal saves reject the redirected ${redirected} directory`, async (t) => {
        const paths = await fixture(t);
        const workspace = join(paths.home, 'workspace');
        const directory = join(paths.home, redirected);
        const root = redirected.endsWith('model-routers') ? workspace : join(workspace, 'model-routers');
        await mkdir(root, { recursive: true });
        await mkdir(join(directory, '..'), { recursive: true });
        await symlink(workspace, directory);
        const original = join(root, 'existing.model-router.yaml');
        await writeFile(original, dump(document));
        const before = (await readdir(workspace, { recursive: true })).sort();

        if (redirected.startsWith('.agents')) {
            assert.throws(() => saveModelRouter(paths, { name: 'new-router', document }), { status: 403 });
            assert.equal(existsSync(join(root, 'new-router.model-router.yaml')), false);
        }

        const edited = { ...document, 'display-name': 'Must not replace the workspace router' };
        assert.throws(
            () =>
                saveModelRouter(paths, {
                    path: join(
                        paths.home,
                        redirected.startsWith('.agents') ? '.agents' : '.copilot',
                        'model-routers',
                        'existing.model-router.yaml',
                    ),
                    expected: document,
                    document: edited,
                }),
            { status: 403 },
        );
        assert.deepEqual(load(await readFile(original, 'utf8')), document);
        assert.deepEqual((await readdir(workspace, { recursive: true })).sort(), before);
    });
}

function failRouterWrites(t, code) {
    const original = fs.writeFileSync;
    const error = Object.assign(new Error(`Injected partial write: ${code}`), { code });
    let descriptor;
    // Simulate the OS accepting a prefix before failing; keep actual open/write/cleanup and discovery code.
    const write = t.mock.method(fs, 'writeFileSync', (destination, content, options) => {
        descriptor = destination;
        original(destination, String(content).slice(0, 20), options);

        throw error;
    });

    syncBuiltinESMExports();

    const restore = () => {
        write.mock.restore();
        syncBuiltinESMExports();
    };

    t.after(restore);

    return { error, restore, descriptor: () => descriptor };
}

for (const code of ['ENOSPC', 'EFBIG']) {
    test(`a partial ${code} create closes and removes only its new file so retry succeeds`, async (t) => {
        const paths = await fixture(t);
        const file = join(paths.home, '.agents/model-routers/retry.model-router.yaml');
        const failure = failRouterWrites(t, code);
        assert.throws(() => saveModelRouter(paths, { name: 'retry', document }), failure.error);
        assert.equal(existsSync(file), false);
        assert.throws(() => fs.fstatSync(failure.descriptor()), { code: 'EBADF' });
        failure.restore();
        assert.equal(saveModelRouter(paths, { name: 'retry', document }), file);
        assert.deepEqual(load(await readFile(file, 'utf8')), document);
        assert.deepEqual(
            discoverModelRouters(paths).routers.map((router) => router.id),
            ['router:retry'],
        );
    });
}

test('a failed replacement write preserves the original and removes its temporary file', async (t) => {
    const paths = await fixture(t);
    const file = saveModelRouter(paths, { name: 'original', document });
    const before = await readFile(file, 'utf8');
    const failure = failRouterWrites(t, 'ENOSPC');
    assert.throws(
        () =>
            saveModelRouter(paths, {
                path: file,
                expected: document,
                document: { ...document, 'display-name': 'Replacement' },
            }),
        failure.error,
    );
    failure.restore();
    assert.equal(await readFile(file, 'utf8'), before);
    assert.deepEqual(await readdir(join(paths.home, '.agents/model-routers')), ['original.model-router.yaml']);
});

test('an exclusive-open collision never removes the file created by the competing writer', async (t) => {
    const paths = await fixture(t);
    const file = join(paths.home, '.agents/model-routers/race.model-router.yaml');
    const original = fs.openSync;
    const open = t.mock.method(fs, 'openSync', (destination, flags, mode) => {
        if (destination === file && flags === 'wx') {
            const descriptor = original(file, 'wx', 0o600);

            try {
                fs.writeSync(descriptor, 'competing writer contents');
            } finally {
                fs.closeSync(descriptor);
            }
        }

        return original(destination, flags, mode);
    });

    syncBuiltinESMExports();
    t.after(() => {
        open.mock.restore();
        syncBuiltinESMExports();
    });
    assert.throws(() => saveModelRouter(paths, { name: 'race', document }), { code: 'EEXIST' });
    assert.equal(await readFile(file, 'utf8'), 'competing writer contents');
});

test('customizations API refreshes externally added model routers', async (t) => {
    let runtime;
    t.after(() => runtime?.stop());
    const paths = await fixture(t);
    runtime = await startRuntime({ env: { HOME: paths.home, COPILOT_HOME: paths.copilotHome } });

    const before = await runtime.call('GET', '/htp/customizations');
    assert.equal(before.modelRouters.length, 0);

    const directory = join(paths.copilotHome, 'model-routers');
    await mkdir(directory, { recursive: true });
    await writeFile(
        join(directory, 'external.model-router.yaml'),
        dump({ ...document, 'display-name': 'External router' }),
    );

    const after = await runtime.call('GET', '/htp/customizations');
    assert.equal(after.modelRouters.length, 1);
    assert.equal(after.modelRouters[0].displayName, 'External router');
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

test('automatic and legacy switching values round-trip through management save and discovery', async (t) => {
    const paths = await fixture(t);

    for (const switching of [true, false, 'fixed', 'first-turn', 'auto', 'mid-turn']) {
        const updated = { ...document, switching };
        const name = 'switch-' + String(switching);
        const file = saveModelRouter(paths, { name, document: updated });
        assert.equal(load(await readFile(file, 'utf8')).switching, switching);
        const found = discoverModelRouters(paths).routers.find(({ id }) => id === 'router:' + name);
        assert.equal(found.switching, switching);
        saveModelRouter(paths, {
            path: file,
            expected: updated,
            document: { ...updated, description: 'Editing only' },
        });
        assert.equal(load(await readFile(file, 'utf8')).switching, switching);
    }
});
