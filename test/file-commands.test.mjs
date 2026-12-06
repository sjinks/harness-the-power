import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createServer } from 'vite';
import { createEntry, deleteEntry, renameEntry } from '../dist/runtime/files.js';

const server = await createServer({ configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(() => server.close());
const { relativeFilePath, runFileCommand, treePath } = await server.ssrLoadModule('/src/renderer/lib/file-commands.ts');
const { AppController } = await server.ssrLoadModule('/src/renderer/state/controller.ts');

async function fixture(t) {
    const home = await mkdtemp(join(tmpdir(), 'htp-file-commands-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const root = join(home, 'workspace with spaces');
    const folder = join(root, 'каталог');
    await mkdir(folder, { recursive: true });
    const file = join(folder, 'source file.ts');
    await writeFile(file, 'original');
    const app = new AppController();
    // Replace HTTP transport with the real production filesystem operations in an isolated directory.
    Object.defineProperty(app, 'api', {
        value: {
            createEntry: async (path, type) => createEntry(path, type),
            renameEntry: async (from, to) => renameEntry(from, to),
            deleteEntry: async (path) => deleteEntry(path),
        },
    });
    return { app, root, folder, file, home, target: { path: file, workspacePath: root, type: 'file' } };
}

for (const selected of ['root', 'folder', 'file']) {
    for (const command of ['new-file', 'new-folder']) {
        test(`${command} targets the selected ${selected === 'file' ? 'file parent' : selected}`, async (t) => {
            const f = await fixture(t);
            const targets = {
                root: { path: f.root, workspacePath: f.root, type: 'directory' },
                folder: { path: f.folder, workspacePath: f.root, type: 'directory' },
                file: f.target,
            };
            const target = targets[selected];
            const pending = runFileCommand(f.app, target, command);
            f.app.answerDialog('новий файл');
            await pending;
            const created = join(selected === 'root' ? f.root : f.folder, 'новий файл');
            assert.equal((await stat(created)).isDirectory(), command === 'new-folder');
            if (command === 'new-file') {
                assert.equal(await readFile(created, 'utf8'), '');
            }
            assert.equal(f.app.state.fileRevision, 1);
        });
    }
}

test('renaming a folder preserves editor identities and reopening old/new paths cannot replace or duplicate tabs', async (t) => {
    const f = await fixture(t);
    await f.app.openFile(f.file, f.root, 'каталог/source file.ts');
    const originalId = f.app.state.activeTabId;
    const pending = runFileCommand(f.app, { path: f.folder, workspacePath: f.root, type: 'directory' }, 'rename');
    f.app.answerDialog('renamed каталог');
    await pending;
    const renamed = join(f.root, 'renamed каталог/source file.ts');
    assert.equal(await readFile(renamed, 'utf8'), 'original');
    assert.equal(f.app.state.tabs[0].id, originalId, 'stable editor identity retains unsaved editor state');
    assert.equal(f.app.state.tabs[0].path, renamed);
    assert.equal(f.app.state.tabs[0].relativePath, 'renamed каталог/source file.ts');
    await f.app.openFile(renamed, f.root);
    assert.equal(f.app.state.tabs.length, 1);
    await f.app.openFile(f.file, f.root);
    assert.equal(f.app.state.tabs.length, 2);
    assert.notEqual(f.app.state.tabs[1].id, originalId);
    assert.equal(f.app.state.tabs[0].path, renamed);
    f.app.openTab({ kind: 'file', path: renamed, title: 'source file.ts' }, { id: `file:${renamed}` });
    assert.equal(f.app.state.tabs.length, 2, 'explicit file IDs must still reuse the renamed editor');
    assert.equal(f.app.state.activeTabId, originalId);
});

test('delete identifies a nonempty folder, requires confirmation and closes only editors inside that entry', async (t) => {
    const f = await fixture(t);
    await f.app.openFile(f.file, f.root);
    await f.app.openFile(join(f.root, 'каталог-keep/other.ts'), f.root);
    const target = { path: f.folder, workspacePath: f.root, type: 'directory' };
    const cancelled = runFileCommand(f.app, target, 'delete');
    assert.match(f.app.state.dialogs[0].message, /everything inside it/);
    assert.ok(f.app.state.dialogs[0].message.includes(f.folder));
    f.app.answerDialog(false);
    await cancelled;
    assert.equal(await readFile(f.file, 'utf8'), 'original');
    assert.equal(f.app.state.tabs.length, 2);
    const confirmed = runFileCommand(f.app, target, 'delete');
    f.app.answerDialog(true);
    await confirmed;
    await assert.rejects(stat(f.folder), { code: 'ENOENT' });
    assert.deepEqual(
        f.app.state.tabs.map((tab) => tab.path),
        [join(f.root, 'каталог-keep/other.ts')],
    );
    assert.equal(f.app.state.fileRevision, 1);
});

test('copy actions preserve absolute Unicode/spaced paths and produce workspace-relative paths', async (t) => {
    const f = await fixture(t);
    const copied = [];
    const previous = globalThis.window;
    globalThis.window = { htp: { copyText: async (text) => copied.push(text) } };
    t.after(() => {
        if (previous === undefined) delete globalThis.window;
        else globalThis.window = previous;
    });
    await runFileCommand(f.app, f.target, 'copy-full-path');
    await runFileCommand(f.app, f.target, 'copy-relative-path');
    await runFileCommand(f.app, { path: f.root, workspacePath: f.root, type: 'directory' }, 'copy-relative-path');
    assert.deepEqual(copied, [f.file, 'каталог/source file.ts', '.']);
});

test('collisions reject create and rename without overwriting files or changing editor paths', async (t) => {
    const f = await fixture(t);
    const other = join(f.folder, 'other.ts');
    await writeFile(other, 'keep destination');
    await f.app.openFile(f.file, f.root);
    const originalTabs = f.app.state.tabs;
    const rename = runFileCommand(f.app, f.target, 'rename');
    const rejected = assert.rejects(rename, { status: 409 });
    f.app.answerDialog('other.ts');
    await rejected;
    assert.equal(await readFile(other, 'utf8'), 'keep destination');
    assert.equal(await readFile(f.file, 'utf8'), 'original');
    assert.strictEqual(f.app.state.tabs, originalTabs);
    for (const command of ['new-file', 'new-folder']) {
        const create = runFileCommand(f.app, f.target, command);
        const rejected = assert.rejects(create, { status: 409 });
        f.app.answerDialog('other.ts');
        await rejected;
        assert.equal(await readFile(other, 'utf8'), 'keep destination');
    }
    const existingFolder = runFileCommand(
        f.app,
        { path: f.root, workspacePath: f.root, type: 'directory' },
        'new-folder',
    );
    const folderRejected = assert.rejects(existingFolder, { status: 409 });
    f.app.answerDialog('каталог');
    await folderRejected;
    assert.equal((await stat(f.folder)).isDirectory(), true);
    renameEntry(f.file, f.file);
    assert.equal(await readFile(f.file, 'utf8'), 'original');
    assert.equal(f.app.state.fileRevision, 0);
});

test('nested-workspace renames retain each tab workspace and its relative language-server path', async (t) => {
    const f = await fixture(t);
    const source = join(f.folder, 'src');
    await mkdir(source);
    for (const name of ['a.ts', 'b.ts', 'c.ts']) {
        await writeFile(join(source, name), name);
    }
    await f.app.openFile(join(source, 'a.ts'), f.root, 'каталог/src/a.ts');
    await f.app.openFile(join(source, 'b.ts'), f.folder, 'src/b.ts');
    await f.app.openFile(join(source, 'c.ts'));
    const pending = runFileCommand(f.app, { path: source, workspacePath: f.folder, type: 'directory' }, 'rename');
    f.app.answerDialog('lib');
    await pending;
    assert.deepEqual(
        f.app.state.tabs.map(({ workspacePath, relativePath }) => ({ workspacePath, relativePath })),
        [
            { workspacePath: f.root, relativePath: 'каталог/lib/a.ts' },
            { workspacePath: f.folder, relativePath: 'lib/b.ts' },
            { workspacePath: undefined, relativePath: 'lib/c.ts' },
        ],
    );
});

test('tree path construction and relative paths agree for Windows and POSIX roots and trailing separators', () => {
    for (const [root, full] of [
        ['C:\\repo\\', 'C:/repo/a.ts'],
        ['C:\\', 'C:/a.ts'],
        ['/', '/a.ts'],
        ['/repo/', '/repo/a.ts'],
    ]) {
        assert.equal(treePath(root, 'a.ts'), full);
        assert.equal(relativeFilePath(root, full), 'a.ts');
        assert.equal(relativeFilePath(root, root), '.');
    }
});

test(
    'POSIX backslashes remain filename characters and never alias another subtree',
    {
        skip: process.platform === 'win32',
    },
    async (t) => {
        const f = await fixture(t);
        const literal = join(f.root, 'literal\\folder');
        const separated = join(f.root, 'literal', 'folder');
        await mkdir(literal);
        await mkdir(separated, { recursive: true });
        await writeFile(join(literal, 'a.ts'), 'LITERAL');
        await writeFile(join(separated, 'a.ts'), 'KEEP_OTHER_SUBTREE');
        await f.app.openFile(join(literal, 'a.ts'), f.root);
        await f.app.openFile(join(separated, 'a.ts'), f.root);
        const pending = runFileCommand(f.app, { path: literal, workspacePath: f.root, type: 'directory' }, 'delete');
        f.app.answerDialog(true);
        await pending;
        await assert.rejects(stat(literal), { code: 'ENOENT' });
        assert.equal(await readFile(join(separated, 'a.ts'), 'utf8'), 'KEEP_OTHER_SUBTREE');
        assert.deepEqual(
            f.app.state.tabs.map((tab) => tab.path),
            [join(separated, 'a.ts')],
        );
    },
);

test('mixed Windows separators remap link-opened tabs on rename and close only the deleted subtree', async (t) => {
    const f = await fixture(t);
    const calls = [];
    // Windows paths cannot be materialized on this Linux fixture; replace only
    // filesystem transport, keeping the real dialogs, controller and tab matching.
    f.app.api.renameEntry = async (from, to) => calls.push({ from, to });
    f.app.api.deleteEntry = async (path) => calls.push({ delete: path });
    await f.app.openFile('C:/repo/pkg/a.ts', 'C:\\repo', 'pkg/a.ts');
    await f.app.openFile('C:\\repo\\pkg\\b.ts', 'C:/repo', 'pkg/b.ts');
    await f.app.openFile('C:/repo/pkg-keep/c.ts', 'C:/repo', 'pkg-keep/c.ts');
    const target = { path: 'C:\\repo/pkg', workspacePath: 'C:\\repo\\', type: 'directory' };
    const pending = runFileCommand(f.app, target, 'rename');
    f.app.answerDialog('lib');
    await pending;
    assert.deepEqual(
        f.app.state.tabs.map((tab) => tab.path),
        ['C:/repo/lib/a.ts', 'C:/repo/lib/b.ts', 'C:/repo/pkg-keep/c.ts'],
    );
    assert.deepEqual(
        f.app.state.tabs.map((tab) => tab.relativePath),
        ['lib/a.ts', 'lib/b.ts', 'pkg-keep/c.ts'],
    );
    const deletion = runFileCommand(f.app, { ...target, path: 'C:\\repo\\lib' }, 'delete');
    f.app.answerDialog(true);
    await deletion;
    assert.deepEqual(
        f.app.state.tabs.map((tab) => tab.path),
        ['C:/repo/pkg-keep/c.ts'],
    );
    assert.deepEqual(calls, [{ from: 'C:/repo/pkg', to: 'C:/repo/lib' }, { delete: 'C:/repo/lib' }]);
});

for (const type of ['file', 'directory', 'symlink']) {
    test(`a concurrent ${type} destination is never replaced by rename`, async (t) => {
        const f = await fixture(t);
        const source = type === 'directory' ? f.folder : f.file;
        const destination = join(f.root, 'raced destination');
        const mkdirSync = fs.mkdirSync;
        let raced = false;
        // Place a real competing entry after the preliminary absence check,
        // immediately before the production move reaches the native syscall.
        const mocked = t.mock.method(fs, 'mkdirSync', (path, ...args) => {
            const result = mkdirSync(path, ...args);
            if (!raced && path === f.root) {
                raced = true;
                if (type === 'directory') {
                    mkdirSync(destination);
                } else if (type === 'symlink') {
                    fs.symlinkSync(join(f.root, 'missing target'), destination);
                } else {
                    fs.writeFileSync(destination, 'KEEP_CONCURRENT_DESTINATION');
                }
            }
            return result;
        });
        syncBuiltinESMExports();
        t.after(() => {
            mocked.mock.restore();
            syncBuiltinESMExports();
        });
        assert.throws(() => renameEntry(source, destination), { status: 409 });
        assert.equal(raced, true);
        assert.equal(await readFile(f.file, 'utf8'), 'original');
        if (type === 'directory') {
            assert.deepEqual(await readdir(destination), []);
        } else if (type === 'symlink') {
            assert.equal(fs.readlinkSync(destination), join(f.root, 'missing target'));
        } else {
            assert.equal(await readFile(destination, 'utf8'), 'KEEP_CONCURRENT_DESTINATION');
        }
    });
}

test('native rename rejects null bytes instead of truncating a source path at the FFI boundary', async (t) => {
    const f = await fixture(t);
    const destination = join(f.root, 'destination');
    assert.throws(() => renameEntry(f.file + '\0suffix', destination), { status: 400 });
    assert.equal(await readFile(f.file, 'utf8'), 'original');
    await assert.rejects(stat(destination), { code: 'ENOENT' });
});

test('invalid names, workspace-root mutation and outside entries are rejected without filesystem effects', async (t) => {
    const f = await fixture(t);
    for (const name of ['', '.', '..', '../escape', 'folder/name', 'bad\\name', '\0bad']) {
        const pending = runFileCommand(f.app, f.target, 'new-file');
        const rejected = assert.rejects(pending, /single file or folder name/);
        f.app.answerDialog(name);
        await rejected;
    }
    for (const command of ['rename', 'delete']) {
        await assert.rejects(
            runFileCommand(f.app, { path: f.root, workspacePath: f.root, type: 'directory' }, command),
            /workspace root cannot/,
        );
    }
    await assert.rejects(
        runFileCommand(f.app, { path: join(f.home, 'outside'), workspacePath: f.root, type: 'file' }, 'delete'),
        /outside this workspace/,
    );
    assert.deepEqual(await readdir(f.folder), ['source file.ts']);
    assert.equal(f.app.state.fileRevision, 0);
});
