import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createServer } from 'vite';
import { createEntry, deleteEntry, renameEntry } from '../dist/runtime/files.js';

const server = await createServer({ configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(() => server.close());
const { runFileCommand } = await server.ssrLoadModule('/src/renderer/lib/file-commands.ts');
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
