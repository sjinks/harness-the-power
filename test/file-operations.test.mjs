import './helpers/offline-sdk.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createEntry, deleteEntry, renameEntry } from '../dist/runtime/files.js';
import { mutateEntry } from '../dist/runtime/file-mutations.js';

function fixture(t) {
    const root = fs.mkdtempSync(join(tmpdir(), 'htp-file-operations-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    return root;
}

test('creation without parent creation never recreates a missing parent', (t) => {
    const root = fixture(t);
    const missing = join(root, 'missing');

    for (const type of ['file', 'directory']) {
        assert.throws(() => createEntry(join(missing, type), type, '', false), { code: 'ENOENT' });
        assert.equal(fs.existsSync(missing), false);
    }
});

test('creation preserves the default behavior of creating missing parents', (t) => {
    const root = fixture(t);
    const file = join(root, 'missing', 'nested', 'file.txt');
    createEntry(file, 'file', 'contents');
    assert.equal(fs.readFileSync(file, 'utf8'), 'contents');
});

test('native Explorer create, rename and delete work for Unicode files and nonempty folders', (t) => {
    const root = fixture(t);
    const folder = join(root, 'каталог α');
    const file = join(folder, 'notes β.txt');
    createEntry(folder, 'directory');
    createEntry(file, 'file', 'ORIGINAL');
    assert.equal(fs.readFileSync(file, 'utf8'), 'ORIGINAL');
    assert.throws(() => createEntry(file, 'file', 'REPLACEMENT'), { status: 409 });
    assert.equal(fs.readFileSync(file, 'utf8'), 'ORIGINAL');

    const renamedFile = join(folder, 'renamed γ.txt');
    renameEntry(file, renamedFile);
    assert.equal(fs.readFileSync(renamedFile, 'utf8'), 'ORIGINAL');
    assert.equal(fs.existsSync(file), false);
    const renamedFolder = join(root, 'renamed δ');
    renameEntry(folder, renamedFolder);
    assert.equal(fs.readFileSync(join(renamedFolder, 'renamed γ.txt'), 'utf8'), 'ORIGINAL');
    assert.equal(fs.existsSync(folder), false);

    deleteEntry(renamedFolder);
    deleteEntry(renamedFolder);
    assert.deepEqual(fs.readdirSync(root), []);
});

test('trusted Explorer operations follow external directory links and deleting the link leaves its target intact', (t) => {
    const root = fixture(t);
    const workspace = join(root, 'workspace');
    const outside = join(root, 'outside');
    createEntry(workspace, 'directory');
    createEntry(outside, 'directory');
    const link = join(workspace, 'linked');
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    createEntry(join(link, 'created.txt'), 'file', 'TRUSTED_USER');
    assert.equal(fs.readFileSync(join(outside, 'created.txt'), 'utf8'), 'TRUSTED_USER');
    renameEntry(join(link, 'created.txt'), join(link, 'renamed.txt'));
    assert.equal(fs.existsSync(join(outside, 'created.txt')), false);
    assert.equal(fs.readFileSync(join(outside, 'renamed.txt'), 'utf8'), 'TRUSTED_USER');
    deleteEntry(join(link, 'renamed.txt'));
    assert.deepEqual(fs.readdirSync(outside), []);
    createEntry(join(outside, 'keep.txt'), 'file', 'KEEP_TARGET');
    deleteEntry(link);
    assert.equal(fs.existsSync(link), false);
    assert.equal(fs.readFileSync(join(outside, 'keep.txt'), 'utf8'), 'KEEP_TARGET');
});

for (const type of ['file', 'directory']) {
    test(`case-only ${type} rename changes on-disk spelling and preserves contents`, (t) => {
        const root = fixture(t);
        const source = join(root, 'notes');
        const target = join(root, 'Notes');
        createEntry(source, type, 'KEEP_FILE');

        if (type === 'directory') {
            createEntry(join(source, 'child.txt'), 'file', 'KEEP_CHILD');
        }

        renameEntry(source, target);
        assert.deepEqual(fs.readdirSync(root), ['Notes']);
        const contentPath = type === 'directory' ? join(target, 'child.txt') : target;
        assert.equal(fs.readFileSync(contentPath, 'utf8'), type === 'directory' ? 'KEEP_CHILD' : 'KEEP_FILE');
    });

    test(`a distinct existing ${type} is never replaced`, (t) => {
        const root = fixture(t);
        const source = join(root, 'source');
        const target = join(root, 'destination');
        createEntry(source, type, 'SOURCE');
        createEntry(target, type, 'DESTINATION');

        if (type === 'directory') {
            createEntry(join(source, 'child.txt'), 'file', 'SOURCE_CHILD');
        }

        assert.throws(() => renameEntry(source, target), { status: 409 });
        assert.deepEqual(fs.readdirSync(root).sort(), ['destination', 'source']);

        if (type === 'directory') {
            assert.equal(fs.readFileSync(join(source, 'child.txt'), 'utf8'), 'SOURCE_CHILD');
            assert.deepEqual(fs.readdirSync(target), []);
        } else {
            assert.equal(fs.readFileSync(source, 'utf8'), 'SOURCE');
            assert.equal(fs.readFileSync(target, 'utf8'), 'DESTINATION');
        }
    });
}

test('case-only staging succeeds and leaves no temporary entry', (t) => {
    const root = fixture(t);
    const source = join(root, 'notes');
    const target = join(root, 'Notes');
    createEntry(source, 'file', 'KEEP_FILE');
    const lstatSync = fs.lstatSync;
    // Force the existing-alias lookup used by a case-insensitive volume. Every
    // move still uses Node's filesystem APIs on real isolated files.
    const mocked = t.mock.method(fs, 'lstatSync', (path, options) => {
        if (path === target) {
            return lstatSync(source, options);
        }

        return lstatSync(path, options);
    });

    syncBuiltinESMExports();
    t.after(() => {
        mocked.mock.restore();
        syncBuiltinESMExports();
    });
    renameEntry(source, target);
    assert.deepEqual(fs.readdirSync(root), ['Notes']);
    assert.equal(fs.readFileSync(target, 'utf8'), 'KEEP_FILE');
});

test('mutation identity distinguishes a separate hardlink entry from a directory-link alias', (t) => {
    const root = fixture(t);
    const source = join(root, 'source');
    const target = join(root, 'target');
    const hardlink = join(root, 'hardlink');
    const alias = join(root, 'alias');
    createEntry(source, 'file', 'KEEP_HARDLINK');
    fs.linkSync(source, hardlink);
    fs.symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const result = mutateEntry(
        source,
        target,
        [],
        [
            { id: 'alias', path: join(alias, 'source'), workspacePath: root },
            { id: 'hardlink', path: hardlink, workspacePath: root },
        ],
    );
    const wire = (path) => (process.platform === 'win32' ? path.replaceAll('\\', '/') : path);
    assert.deepEqual(result.affectedTabs, [
        {
            id: 'alias',
            previousPath: join(alias, 'source'),
            path: wire(join(fs.realpathSync(root), 'target')),
            relativePath: 'target',
        },
    ]);
    assert.equal(fs.readFileSync(hardlink, 'utf8'), 'KEEP_HARDLINK');
    assert.equal(fs.readFileSync(target, 'utf8'), 'KEEP_HARDLINK');
    assert.equal(fs.existsSync(source), false);
});

test('invalid editor snapshots and failed identity reads reject before mutation', (t) => {
    const root = fixture(t);
    const source = join(root, 'source');
    const target = join(root, 'target');
    createEntry(source, 'file', 'UNCHANGED');

    for (const tabs of [
        null,
        {},
        [{ id: 'bad', path: 'relative' }],
        [{ id: 'bad', path: source, workspacePath: 42 }],
    ]) {
        assert.throws(() => mutateEntry(source, target, [], tabs), { status: 400 });
        assert.equal(fs.readFileSync(source, 'utf8'), 'UNCHANGED');
        assert.equal(fs.existsSync(target), false);
    }

    const lstatSync = fs.lstatSync;
    // Permission bits are not a reliable failure fixture under privileged runners; inject only the failed metadata read.
    const mocked = t.mock.method(fs, 'lstatSync', (path, options) => {
        if (path === source) {
            throw Object.assign(new Error('identity read denied'), { code: 'EACCES' });
        }

        return lstatSync(path, options);
    });

    syncBuiltinESMExports();
    t.after(() => {
        mocked.mock.restore();
        syncBuiltinESMExports();
    });
    assert.throws(() => mutateEntry(source, target, [root]), { code: 'EACCES' });
    assert.equal(fs.readFileSync(source, 'utf8'), 'UNCHANGED');
    assert.equal(fs.existsSync(target), false);
});

test('editor snapshot limit accepts the boundary and rejects one extra entry without filesystem effects', (t) => {
    const root = fixture(t);
    const source = join(root, 'already-missing');
    const tabs = Array.from({ length: 10000 }, (_, index) => ({ id: String(index), path: source }));
    assert.deepEqual(mutateEntry(source, undefined, [], tabs), { affectedTabs: [] });
    assert.throws(() => mutateEntry(source, undefined, [], [...tabs, tabs[0]]), { status: 400 });
    assert.deepEqual(fs.readdirSync(root), []);
});

test('a case-only collision restores the source without changing a distinct destination', (t) => {
    const root = fixture(t);
    const source = join(root, 'notes');
    const target = join(root, 'Notes');
    createEntry(source, 'file', 'SOURCE');

    try {
        fs.writeFileSync(target, 'DESTINATION', { flag: 'wx' });
    } catch (error) {
        if (error.code === 'EEXIST') {
            t.skip('This volume cannot contain distinct case-only sibling entries.');

            return;
        }

        throw error;
    }

    assert.throws(() => renameEntry(source, target), { status: 409 });
    assert.equal(fs.readFileSync(source, 'utf8'), 'SOURCE');
    assert.equal(fs.readFileSync(target, 'utf8'), 'DESTINATION');
    assert.deepEqual(fs.readdirSync(root).sort(), ['Notes', 'notes']);
});
