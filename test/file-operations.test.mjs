import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createEntry, deleteEntry, renameEntry } from '../dist/runtime/files.js';

function fixture(t) {
    const root = fs.mkdtempSync(join(tmpdir(), 'htp-file-operations-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}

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
    // move still uses the real native backend and real isolated files.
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
