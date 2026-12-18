import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join as joinNative } from 'node:path';
import { after, test } from 'node:test';
import { createServer } from 'vite';
import { createEntry, renameEntry } from '../dist/runtime/files.js';
import { mutateEntry } from '../dist/runtime/file-mutations.js';
import { git, gitStatus } from '../dist/runtime/git.js';

const server = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: 'custom',
});
after(() => server.close());
const { relativeFilePath, runFileCommand, treePath } = await server.ssrLoadModule('/src/renderer/lib/file-commands.ts');
const { AppController } = await server.ssrLoadModule('/src/renderer/state/controller.ts');

function join(...parts) {
    const path = joinNative(...parts);
    return process.platform === 'win32' ? path.replaceAll('\\', '/') : path;
}

async function fixture(t, waitForMutationResponse = async () => {}, gitDiff = async () => ({})) {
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
            createEntry: async (path, type, content, createParents) => createEntry(path, type, content, createParents),
            renameEntry: async (from, to, tabs) => {
                const result = mutateEntry(
                    from,
                    to,
                    app.state.workspaces.map((workspace) => workspace.path),
                    tabs,
                );
                await waitForMutationResponse();
                return result;
            },
            deleteEntry: async (path, tabs) => {
                const result = mutateEntry(
                    path,
                    undefined,
                    app.state.workspaces.map((workspace) => workspace.path),
                    tabs,
                );
                await waitForMutationResponse();
                return result;
            },
            gitStatus: async () => ({ isRepo: false, files: [] }),
            writeFile: async (path, content) => writeFile(path, content),
            gitDiff,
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

for (const mutation of ['rename', 'delete']) {
    for (const creation of ['new-file', 'new-folder']) {
        test(`${creation} rejects a stale folder while ${mutation} is pending`, async (t) => {
            const entered = Promise.withResolvers();
            const release = Promise.withResolvers();
            t.after(() => release.resolve());
            const f = await fixture(t, async () => {
                entered.resolve();
                await release.promise;
            });
            const target = { path: f.folder, workspacePath: f.root, type: 'directory' };
            const pending = runFileCommand(f.app, target, mutation);
            f.app.answerDialog(mutation === 'rename' ? 'renamed' : true);
            await entered.promise;

            const create = runFileCommand(f.app, target, creation);
            f.app.answerDialog('new-entry');
            await assert.rejects(create, /file tree changed/i);
            await assert.rejects(stat(f.folder), { code: 'ENOENT' });
            release.resolve();
            await pending;
        });
    }
}

test('creation rejects a destination selected before a completed mutation', async (t) => {
    const f = await fixture(t);
    const target = { path: f.folder, workspacePath: f.root, type: 'directory' };
    const create = runFileCommand(f.app, target, 'new-file');
    await f.app.runFileMutation(async () => {});
    f.app.answerDialog('new-entry');
    await assert.rejects(create, /file tree changed/i);
    await assert.rejects(stat(join(f.folder, 'new-entry')), { code: 'ENOENT' });
});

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

for (const command of ['rename', 'delete']) {
    for (const response of [undefined, {}]) {
        test(`${command} reconciles editors when an older runtime returns ${response ? 'no tab list' : 'no body'}`, async (t) => {
            const f = await fixture(t);
            await f.app.openFile(f.file, f.root, 'каталог/source file.ts');
            const originalId = f.app.state.activeTabId;
            const method = command === 'rename' ? 'renameEntry' : 'deleteEntry';
            const mutate = f.app.api[method];
            f.app.api[method] = async (...args) => {
                await mutate(...args);
                return response;
            };

            const pending = runFileCommand(
                f.app,
                { path: f.folder, workspacePath: f.root, type: 'directory' },
                command,
            );
            f.app.answerDialog(command === 'rename' ? 'renamed' : true);
            await pending;

            if (command === 'rename') {
                const renamed = join(f.root, 'renamed/source file.ts');
                assert.equal(await readFile(renamed, 'utf8'), 'original');
                assert.equal(f.app.state.tabs[0].id, originalId);
                assert.equal(f.app.state.tabs[0].path, renamed);
                assert.equal(f.app.state.tabs[0].relativePath, 'renamed/source file.ts');
            } else {
                await assert.rejects(stat(f.folder), { code: 'ENOENT' });
                assert.equal(f.app.state.tabs.length, 0);
            }
        });
    }
}

for (const command of ['rename', 'delete']) {
    test(`${command} prevents opening stale editors while its response is pending`, async (t) => {
        let release;
        let notifyStarted;
        const response = new Promise((resolve) => {
            release = resolve;
        });
        const started = new Promise((resolve) => {
            notifyStarted = resolve;
        });
        const f = await fixture(t, () => {
            notifyStarted();
            return response;
        });
        await f.app.openFile(f.file, f.root);

        const target = { path: f.folder, workspacePath: f.root, type: 'directory' };
        const pending = runFileCommand(f.app, target, command);
        f.app.answerDialog(command === 'rename' ? 'renamed' : true);
        await started;
        await f.app.openFile(join(f.folder, 'late.ts'), f.root);
        await f.app.revealFile(join(f.folder, 'revealed.ts'));
        await f.app.openDiff(f.root, 'каталог/late.ts');

        assert.equal(f.app.state.tabs.length, 1);
        assert.ok(f.app.state.toasts.some((toast) => toast.message === 'File operation in progress'));
        release();
        await pending;

        if (command === 'rename') {
            assert.equal(f.app.state.tabs[0].path, join(f.root, 'renamed/source file.ts'));
        } else {
            assert.equal(f.app.state.tabs.length, 0);
        }
        await f.app.openFile(join(f.folder, 'after.ts'), f.root);
        assert.ok(f.app.state.tabs.some((tab) => tab.path === join(f.folder, 'after.ts')));
    });
}

test('a diff requested before a mutation cannot open after the mutation completes', async (t) => {
    let releaseDiff;
    const diffResponse = new Promise((resolve) => {
        releaseDiff = resolve;
    });
    const f = await fixture(
        t,
        async () => {},
        () => diffResponse,
    );
    const diff = f.app.openDiff(f.root, 'каталог/source file.ts');
    const rename = runFileCommand(f.app, f.target, 'rename');
    f.app.answerDialog('renamed.ts');
    await rename;
    releaseDiff({ original: 'old', modified: 'new' });
    await diff;

    assert.equal(
        f.app.state.tabs.some((tab) => tab.kind === 'diff'),
        false,
    );
    assert.ok(f.app.state.toasts.some((toast) => toast.message === 'File operation occurred'));
});

test('file opening remains blocked until all concurrent mutations settle', async (t) => {
    const f = await fixture(t);
    let releaseFirst;
    let releaseSecond;
    const firstResponse = new Promise((resolve) => {
        releaseFirst = resolve;
    });
    const secondResponse = new Promise((resolve) => {
        releaseSecond = resolve;
    });
    const first = f.app.runFileMutation(() => firstResponse);
    const second = f.app.runFileMutation(() => secondResponse);

    releaseFirst();
    await first;
    await f.app.openFile(f.file, f.root);
    assert.equal(f.app.state.tabs.length, 0);

    releaseSecond();
    await second;
    await f.app.openFile(f.file, f.root);
    assert.equal(f.app.state.tabs[0].path, f.file);
});

test('overlapping child and parent renames reconcile in order', async (t) => {
    let release;
    let notifyStarted;
    const response = new Promise((resolve) => {
        release = resolve;
    });
    const started = new Promise((resolve) => {
        notifyStarted = resolve;
    });
    let responses = 0;
    const f = await fixture(t, () => {
        responses += 1;
        if (responses === 1) {
            notifyStarted();
            return response;
        }
    });
    await f.app.openFile(f.file, f.root);
    const child = runFileCommand(f.app, f.target, 'rename');
    f.app.answerDialog('child.ts');
    await started;

    let notifyQueued;
    const queued = new Promise((resolve) => {
        notifyQueued = resolve;
    });
    const runMutation = f.app.runFileMutation.bind(f.app);
    f.app.runFileMutation = (operation) => {
        const result = runMutation(operation);
        notifyQueued();
        return result;
    };
    const parent = runFileCommand(f.app, { path: f.folder, workspacePath: f.root, type: 'directory' }, 'rename');
    f.app.answerDialog('renamed');
    await queued;
    assert.equal(await readFile(join(f.folder, 'child.ts'), 'utf8'), 'original');
    await assert.rejects(stat(join(f.root, 'renamed')), { code: 'ENOENT' });
    release();
    await Promise.all([child, parent]);

    const expected = join(f.root, 'renamed/child.ts');
    assert.equal(await readFile(expected, 'utf8'), 'original');
    assert.equal(f.app.state.tabs[0].path, expected);
    assert.equal(f.app.state.tabs[0].relativePath, 'renamed/child.ts');
});

for (const command of ['rename', 'delete']) {
    test(`save queued during ${command} uses the reconciled editor state`, async (t) => {
        let release;
        let notifyStarted;
        const response = new Promise((resolve) => {
            release = resolve;
        });
        const started = new Promise((resolve) => {
            notifyStarted = resolve;
        });
        const f = await fixture(t, () => {
            notifyStarted();
            return response;
        });
        await f.app.openFile(f.file, f.root);
        const id = f.app.state.activeTabId;
        const mutation = runFileCommand(f.app, f.target, command);
        f.app.answerDialog(command === 'rename' ? 'renamed.ts' : true);
        await started;
        const save = f.app.saveFile(id, 'edited');
        release();
        await mutation;
        assert.equal(await save, command === 'rename');
        await assert.rejects(stat(f.file), { code: 'ENOENT' });
        if (command === 'rename') {
            assert.equal(await readFile(join(f.folder, 'renamed.ts'), 'utf8'), 'edited');
        } else {
            assert.equal(f.app.state.tabs.length, 0);
        }
    });
}

test('a mutation waits for an in-flight save before moving the file', async (t) => {
    const f = await fixture(t);
    let release;
    let notifyStarted;
    const response = new Promise((resolve) => {
        release = resolve;
    });
    const started = new Promise((resolve) => {
        notifyStarted = resolve;
    });
    const api = f.app.api;
    api.writeFile = async (path, content) => {
        notifyStarted();
        await response;
        await writeFile(path, content);
    };
    await f.app.openFile(f.file, f.root);
    const save = f.app.saveFile(f.app.state.activeTabId, 'edited before rename');
    await started;
    let notifyQueued;
    const queued = new Promise((resolve) => {
        notifyQueued = resolve;
    });
    const runMutation = f.app.runFileMutation.bind(f.app);
    f.app.runFileMutation = (operation) => {
        const result = runMutation(operation);
        notifyQueued();
        return result;
    };
    const mutation = runFileCommand(f.app, f.target, 'rename');
    f.app.answerDialog('renamed.ts');
    await queued;
    assert.equal(await readFile(f.file, 'utf8'), 'original');
    await assert.rejects(stat(join(f.folder, 'renamed.ts')), { code: 'ENOENT' });
    release();
    await Promise.all([save, mutation]);
    assert.equal(await readFile(join(f.folder, 'renamed.ts'), 'utf8'), 'edited before rename');
    await assert.rejects(stat(f.file), { code: 'ENOENT' });
});

test('a queued save cannot write to a reopened tab with the same ID', async (t) => {
    const f = await fixture(t);
    let release;
    let notifyStarted;
    const response = new Promise((resolve) => {
        release = resolve;
    });
    const started = new Promise((resolve) => {
        notifyStarted = resolve;
    });
    f.app.api.writeFile = async (path, content) => {
        notifyStarted();
        await response;
        await writeFile(path, content);
    };
    await f.app.openFile(f.file, f.root);
    const id = f.app.state.activeTabId;
    const firstSave = f.app.saveFile(id, 'first save');
    await started;
    const save = f.app.saveFile(id, 'stale editor content');
    f.app.closeTab(id);
    await f.app.openFile(f.file, f.root);
    release();
    await firstSave;
    assert.equal(await save, false);
    assert.equal(await readFile(f.file, 'utf8'), 'first save');
});

test('a failed save does not prevent a later mutation', async (t) => {
    const f = await fixture(t);
    await f.app.openFile(f.file, f.root);
    f.app.api.writeFile = async () => {
        throw new Error('write failed');
    };
    await assert.rejects(f.app.saveFile(f.app.state.activeTabId, 'edited'), /write failed/);
    const rename = runFileCommand(f.app, f.target, 'rename');
    f.app.answerDialog('renamed.ts');
    await rename;
    assert.equal(await readFile(join(f.folder, 'renamed.ts'), 'utf8'), 'original');
});

test('a save queued behind a rejected rename writes the original file', async (t) => {
    const f = await fixture(t);
    let release;
    let notifyStarted;
    const response = new Promise((resolve) => {
        release = resolve;
    });
    const started = new Promise((resolve) => {
        notifyStarted = resolve;
    });
    f.app.api.renameEntry = async () => {
        notifyStarted();
        await response;
        throw new Error('rename failed');
    };
    await f.app.openFile(f.file, f.root);
    const rename = runFileCommand(f.app, f.target, 'rename');
    f.app.answerDialog('renamed.ts');
    await started;
    const failure = assert.rejects(rename, /rename failed/);
    const save = f.app.saveFile(f.app.state.activeTabId, 'saved after failure');
    release();
    await failure;
    assert.equal(await save, true);
    assert.equal(await readFile(f.file, 'utf8'), 'saved after failure');
    await assert.rejects(stat(join(f.folder, 'renamed.ts')), { code: 'ENOENT' });
});

test('renamed diffs reuse their identity without replacing old-path or other-workspace diffs', async (t) => {
    const f = await fixture(
        t,
        async () => {},
        async () => ({ original: 'old', modified: 'new' }),
    );
    await f.app.openDiff(f.root, 'каталог/source file.ts');
    const originalId = f.app.state.activeTabId;
    const rename = runFileCommand(f.app, { path: f.folder, workspacePath: f.root, type: 'directory' }, 'rename');
    f.app.answerDialog('renamed');
    await rename;
    await f.app.openDiff(f.root, 'renamed/source file.ts');
    assert.equal(f.app.state.tabs.length, 1);
    assert.equal(f.app.state.activeTabId, originalId);
    await f.app.openDiff(f.root, 'каталог/source file.ts');
    assert.equal(f.app.state.tabs.length, 2);
    assert.notEqual(f.app.state.activeTabId, originalId);
    assert.equal(f.app.state.tabs.find((tab) => tab.id === originalId).path, join(f.root, 'renamed/source file.ts'));
    f.app.openTab({
        kind: 'diff',
        path: join(f.root, 'renamed/source file.ts'),
        workspacePath: '/another',
        title: 'diff',
    });
    assert.equal(f.app.state.tabs.length, 3);
});

test('opening files is restored after a rejected mutation', async (t) => {
    const f = await fixture(t);
    await writeFile(join(f.folder, 'existing.ts'), 'existing');
    const rename = runFileCommand(f.app, f.target, 'rename');
    f.app.answerDialog('existing.ts');
    await assert.rejects(rename, { status: 409 });
    await f.app.openFile(f.file, f.root);
    assert.equal(f.app.state.tabs[0].path, f.file);
});

for (const command of ['rename', 'delete']) {
    test(`${command} ignores relative plan tabs when submitting filesystem editors`, async (t) => {
        const f = await fixture(t);
        f.app.openTab({ kind: 'plan', title: 'Plan', path: '.htp/plans/example.md', workspacePath: f.root });
        await f.app.openFile(f.file, f.root);

        const pending = runFileCommand(f.app, f.target, command);
        f.app.answerDialog(command === 'rename' ? 'renamed.ts' : true);
        await pending;

        assert.equal(
            f.app.state.tabs.some((tab) => tab.kind === 'plan'),
            true,
        );
        if (command === 'rename') {
            const renamed = join(f.folder, 'renamed.ts');
            assert.equal(await readFile(renamed, 'utf8'), 'original');
            assert.equal(f.app.state.tabs.find((tab) => tab.kind === 'file')?.path, renamed);
        } else {
            await assert.rejects(stat(f.file), { code: 'ENOENT' });
            assert.equal(
                f.app.state.tabs.some((tab) => tab.kind === 'file'),
                false,
            );
        }
    });
}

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

test('non-ASCII case-fold equivalents are not treated as Windows drive letters', () => {
    assert.equal(treePath('K:\\repo', 'a.ts'), 'K:\\repo/a.ts');
    assert.equal(treePath('ſ:\\repo', 'a.ts'), 'ſ:\\repo/a.ts');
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

test('case-only rename on a case-sensitive volume preserves distinct sibling editors', async (t) => {
    const f = await fixture(t);
    const sibling = join(f.folder, 'SOURCE FILE.TS');
    try {
        await writeFile(sibling, 'KEEP_DISTINCT_CASE', { flag: 'wx' });
    } catch (error) {
        if (error.code === 'EEXIST') {
            t.skip('This volume cannot contain distinct case-only sibling entries.');
            return;
        }
        throw error;
    }
    await f.app.openFile(f.file, f.root);
    const sourceId = f.app.state.activeTabId;
    await f.app.openFile(sibling, f.root);
    const pending = runFileCommand(f.app, f.target, 'rename');
    f.app.answerDialog('Source file.ts');
    await pending;
    const renamed = join(f.folder, 'Source file.ts');
    assert.equal(await readFile(renamed, 'utf8'), 'original');
    await assert.rejects(stat(f.file), { code: 'ENOENT' });
    assert.equal(f.app.state.tabs.find((tab) => tab.id === sourceId).path, renamed);
    const deletion = runFileCommand(f.app, { ...f.target, path: renamed }, 'delete');
    f.app.answerDialog(true);
    await deletion;
    assert.equal(await readFile(sibling, 'utf8'), 'KEEP_DISTINCT_CASE');
    assert.deepEqual(
        f.app.state.tabs.map((tab) => tab.path),
        [sibling],
    );
});

test('mixed Windows separators remap link-opened tabs on rename and close only the deleted subtree', async (t) => {
    const f = await fixture(t);
    const calls = [];
    // Windows paths cannot be materialized on this Linux fixture; replace only
    // filesystem transport, keeping the real dialogs, controller and tab matching.
    f.app.api.renameEntry = async (from, to) => calls.push({ from, to });
    f.app.api.deleteEntry = async (path) => calls.push({ delete: path });
    await f.app.openFile('C:/REPO/PKG/a.ts', 'C:\\repo', 'PKG/a.ts');
    await f.app.openFile('c:\\repo\\Pkg\\b.ts', 'C:/repo', 'Pkg/b.ts');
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
            assert.equal(join(fs.readlinkSync(destination)), join(f.root, 'missing target'));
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

test(
    'successful Explorer mutations refresh cached Git status for their workspace, not the selected draft',
    { timeout: 10_000 },
    async (t) => {
        const f = await fixture(t);
        assert.equal((await git(f.root, ['init', '--quiet'])).code, 0);
        f.app.api.gitStatus = gitStatus;
        f.app.set({ draft: { ...f.app.state.draft, workspacePath: '/different-workspace' } });
        await f.app.refreshGit(f.root);
        t.mock.timers.enable({ apis: ['setTimeout'] });

        async function expectGitFiles(expected) {
            await new Promise((resolve, reject) => {
                // Observe the public store after the debounced refresh, not just the scheduling call.
                const timeout = setTimeout(() => reject(new Error('Git status did not refresh')), 10_000);
                const unsubscribe = f.app.store.subscribe(() => {
                    const paths = f.app.state.gitStatus?.files.map((file) => file.path).sort();
                    if (JSON.stringify(paths) === JSON.stringify(expected)) {
                        clearTimeout(timeout);
                        unsubscribe();
                        resolve();
                    }
                });
                t.after(unsubscribe);
                t.mock.timers.tick(600);
            });
            assert.equal(f.app.state.gitWorkspacePath, f.root);
        }

        const create = runFileCommand(f.app, f.target, 'new-file');
        f.app.answerDialog('created.txt');
        await create;
        await expectGitFiles(['каталог/created.txt', 'каталог/source file.ts']);

        const rename = runFileCommand(f.app, f.target, 'rename');
        f.app.answerDialog('renamed.ts');
        await rename;
        await expectGitFiles(['каталог/created.txt', 'каталог/renamed.ts']);

        const deletion = runFileCommand(f.app, { ...f.target, path: join(f.folder, 'renamed.ts') }, 'delete');
        f.app.answerDialog(true);
        await deletion;
        await expectGitFiles(['каталог/created.txt']);
    },
);

for (const command of ['rename', 'delete']) {
    for (const registration of ['entry', 'descendant', 'during-dialog']) {
        test(`${command} preserves registered workspaces (${registration})`, async (t) => {
            const f = await fixture(t);
            const nested = join(f.folder, 'nested');
            await mkdir(nested);
            await f.app.openFile(f.file, f.folder, 'source file.ts');
            const tabs = f.app.state.tabs;
            const workspace = { path: registration === 'entry' ? f.folder : nested, name: 'nested' };
            if (registration !== 'during-dialog') {
                f.app.set({ workspaces: [workspace] });
            }
            const pending = runFileCommand(
                f.app,
                { path: f.folder, workspacePath: f.root, type: 'directory' },
                command,
            );
            const rejected = assert.rejects(pending, /Close open workspaces/);
            if (registration === 'during-dialog') {
                f.app.set({ workspaces: [workspace] });
            }
            if (f.app.state.dialogs.length > 0) {
                f.app.answerDialog(command === 'rename' ? 'renamed' : true);
            }
            await rejected;
            assert.equal(await readFile(f.file, 'utf8'), 'original');
            assert.deepEqual(f.app.state.workspaces, [workspace]);
            assert.strictEqual(f.app.state.tabs, tabs);
            assert.equal(f.app.state.fileRevision, 0);
            assert.equal(f.app.state.dialogs.length, 0);
        });
    }
}

test('trusted Explorer mutations follow external directory links but deleting the link preserves its target', async (t) => {
    const f = await fixture(t);
    const outside = join(f.home, 'outside');
    await mkdir(outside);
    const link = join(f.root, 'linked');
    await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    const target = { path: link, workspacePath: f.root, type: 'directory' };
    const create = runFileCommand(f.app, target, 'new-file');
    f.app.answerDialog('created.txt');
    await create;
    assert.equal(await readFile(join(outside, 'created.txt'), 'utf8'), '');
    const rename = runFileCommand(f.app, { ...target, path: join(link, 'created.txt'), type: 'file' }, 'rename');
    f.app.answerDialog('renamed.txt');
    await rename;
    await assert.rejects(stat(join(outside, 'created.txt')), { code: 'ENOENT' });
    assert.equal(await readFile(join(outside, 'renamed.txt'), 'utf8'), '');
    const deletion = runFileCommand(f.app, { ...target, path: join(link, 'renamed.txt'), type: 'file' }, 'delete');
    f.app.answerDialog(true);
    await deletion;
    await assert.rejects(stat(join(outside, 'renamed.txt')), { code: 'ENOENT' });
    await writeFile(join(outside, 'keep.txt'), 'KEEP_TARGET');
    const unlink = runFileCommand(f.app, target, 'delete');
    f.app.answerDialog(true);
    await unlink;
    await assert.rejects(stat(link), { code: 'ENOENT' });
    assert.equal(await readFile(join(outside, 'keep.txt'), 'utf8'), 'KEEP_TARGET');
});

for (const command of ['rename', 'delete']) {
    test(`${command} reconciles dot-segment transcript paths without touching an escaped sibling tab`, async (t) => {
        const f = await fixture(t);
        const aliasedFile = `${f.folder}//./source file.ts`;
        const sibling = join(f.root, 'keep.ts');
        const aliasedSibling = `${f.folder}/../keep.ts`;
        await writeFile(sibling, 'KEEP_UNRELATED_FILE');
        await f.app.revealFile(aliasedFile);
        const affectedId = f.app.state.activeTabId;
        await f.app.revealFile(aliasedSibling);
        const siblingId = f.app.state.activeTabId;

        const target = command === 'rename' ? { path: f.folder, workspacePath: f.root, type: 'directory' } : f.target;
        const pending = runFileCommand(f.app, target, command);
        f.app.answerDialog(command === 'rename' ? 'renamed' : true);
        await pending;

        const folder = command === 'rename' ? join(f.root, 'renamed') : f.folder;
        if (command === 'rename') {
            const renamed = join(folder, 'source file.ts');
            assert.equal(await readFile(renamed, 'utf8'), 'original');
            assert.equal(f.app.state.tabs.find((tab) => tab.id === affectedId)?.path, renamed);
            assert.equal(f.app.state.tabs.find((tab) => tab.id === affectedId)?.relativePath, 'renamed/source file.ts');
        } else {
            await assert.rejects(stat(f.file), { code: 'ENOENT' });
            assert.equal(
                f.app.state.tabs.some((tab) => tab.id === affectedId),
                false,
            );
        }
        const deletion = runFileCommand(f.app, { path: folder, workspacePath: f.root, type: 'directory' }, 'delete');
        f.app.answerDialog(true);
        await deletion;
        assert.equal(await readFile(sibling, 'utf8'), 'KEEP_UNRELATED_FILE');
        assert.deepEqual(
            f.app.state.tabs.map((tab) => tab.id),
            [siblingId],
        );
        assert.equal(f.app.state.tabs[0].path, aliasedSibling);
    });
}

test('deleting a folder never closes a transcript tab whose parent segments resolve outside it', async (t) => {
    const f = await fixture(t);
    const sibling = join(f.root, 'keep.ts');
    await writeFile(sibling, 'KEEP_UNRELATED_FILE');
    await f.app.revealFile(`${f.folder}/../keep.ts`);
    const siblingId = f.app.state.activeTabId;
    const pending = runFileCommand(f.app, { path: f.folder, workspacePath: f.root, type: 'directory' }, 'delete');
    f.app.answerDialog(true);
    await pending;
    assert.equal(await readFile(sibling, 'utf8'), 'KEEP_UNRELATED_FILE');
    assert.deepEqual(
        f.app.state.tabs.map((tab) => tab.id),
        [siblingId],
    );
});

for (const command of ['rename', 'delete']) {
    for (const registration of ['entry', 'descendant', 'during-dialog']) {
        test(`${command} protects a canonical workspace reached through a directory link (${registration})`, async (t) => {
            const f = await fixture(t);
            const outside = join(f.home, 'outside');
            const nested = join(outside, 'pkg');
            await mkdir(nested, { recursive: true });
            await writeFile(join(nested, 'keep.ts'), 'KEEP_WORKSPACE');
            const link = join(f.root, 'external');
            await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
            // Mutate a real directory through a parent link, not the link leaf itself.
            const target = { path: join(link, 'pkg'), workspacePath: f.root, type: 'directory' };
            const workspacePath = registration === 'descendant' ? join(nested, 'child') : nested;
            if (registration === 'descendant') {
                await mkdir(workspacePath);
            }
            const workspace = { path: workspacePath, name: 'registered alias target' };
            if (registration !== 'during-dialog') {
                f.app.set({ workspaces: [workspace] });
            }
            const before = f.app.state.tabs;
            const pending = runFileCommand(f.app, target, command);
            if (registration === 'during-dialog') {
                f.app.set({ workspaces: [workspace] });
            }
            f.app.answerDialog(command === 'rename' ? 'renamed' : true);
            await assert.rejects(pending, /Close open workspaces/);
            assert.equal(await readFile(join(nested, 'keep.ts'), 'utf8'), 'KEEP_WORKSPACE');
            assert.equal(f.app.state.workspaces[0].path, workspacePath);
            assert.equal(f.app.state.tabs, before);
            assert.equal(f.app.state.fileRevision, 0);
            assert.equal((await stat(nested)).isDirectory(), true);
        });
    }

    test(`${command} reconciles real-path editors when the selected entry is beneath an external directory link`, async (t) => {
        const f = await fixture(t);
        const outside = join(f.home, 'outside');
        const source = join(outside, 'pkg');
        await mkdir(source, { recursive: true });
        const file = join(source, 'a.ts');
        const keep = join(outside, 'keep.ts');
        await writeFile(file, 'KEEP_BUFFER_SOURCE');
        await writeFile(keep, 'KEEP_SIBLING');
        const link = join(f.root, 'external');
        await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
        await f.app.openFile(file, outside, 'pkg/a.ts');
        const id = f.app.state.activeTabId;
        await f.app.openFile(keep, outside, 'keep.ts');
        const keepId = f.app.state.activeTabId;
        const target = { path: join(link, 'pkg'), workspacePath: f.root, type: 'directory' };
        const pending = runFileCommand(f.app, target, command);
        f.app.answerDialog(command === 'rename' ? 'renamed' : true);
        await pending;
        assert.equal(await readFile(keep, 'utf8'), 'KEEP_SIBLING');
        if (command === 'rename') {
            const expected = join(fs.realpathSync(outside), 'renamed/a.ts');
            const tab = f.app.state.tabs.find((entry) => entry.id === id);
            assert.equal(tab.path, expected);
            assert.equal(tab.relativePath, 'renamed/a.ts');
            assert.equal(tab.workspacePath, outside);
            assert.equal(await readFile(expected, 'utf8'), 'KEEP_BUFFER_SOURCE');
            assert.deepEqual(
                f.app.state.tabs.map((entry) => entry.id),
                [id, keepId],
            );
        } else {
            assert.deepEqual(
                f.app.state.tabs.map((entry) => entry.id),
                [keepId],
            );
            await assert.rejects(stat(source), { code: 'ENOENT' });
        }
    });

    test(`${command} of a directory link leaves target editors and registered target workspaces unchanged`, async (t) => {
        const f = await fixture(t);
        const outside = join(f.home, 'outside');
        await mkdir(outside);
        const file = join(outside, 'keep.ts');
        await writeFile(file, 'KEEP_TARGET');
        const link = join(f.root, 'external');
        await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
        f.app.set({ workspaces: [{ path: outside, name: 'target' }] });
        await f.app.openFile(file, outside, 'keep.ts');
        const id = f.app.state.activeTabId;
        await f.app.openFile(join(link, 'keep.ts'), f.root, 'external/keep.ts');
        const linkId = f.app.state.activeTabId;
        const pending = runFileCommand(f.app, { path: link, workspacePath: f.root, type: 'directory' }, command);
        f.app.answerDialog(command === 'rename' ? 'renamed-link' : true);
        await pending;
        assert.equal(await readFile(file, 'utf8'), 'KEEP_TARGET');
        assert.equal(f.app.state.tabs.find((tab) => tab.id === id).path, file);
        assert.equal(f.app.state.workspaces[0].path, outside);
        if (command === 'rename') {
            assert.equal(f.app.state.tabs.find((tab) => tab.id === linkId).path, join(f.root, 'renamed-link/keep.ts'));
            assert.equal(f.app.state.tabs.find((tab) => tab.id === linkId).relativePath, 'renamed-link/keep.ts');
        } else {
            assert.deepEqual(
                f.app.state.tabs.map((tab) => tab.id),
                [id],
            );
        }
    });

    test(`${command} reconciles editors beneath a case-aliased directory on a case-insensitive volume`, async (t) => {
        const f = await fixture(t);
        const folder = join(f.root, 'pkg');
        await mkdir(folder);
        await writeFile(join(folder, 'a.ts'), 'CASE_ALIAS');
        const alias = join(f.root, 'PKG/a.ts');
        if (!fs.existsSync(alias)) {
            t.skip('The fixture volume is case-sensitive; distinct-case entries are covered separately.');
            return;
        }
        await f.app.openFile(alias, f.root, 'PKG/a.ts');
        const id = f.app.state.activeTabId;
        const pending = runFileCommand(f.app, { path: folder, workspacePath: f.root, type: 'directory' }, command);
        f.app.answerDialog(command === 'rename' ? 'renamed' : true);
        await pending;
        if (command === 'rename') {
            const tab = f.app.state.tabs[0];
            assert.equal(tab.id, id);
            assert.equal(fs.realpathSync(tab.path), fs.realpathSync(join(f.root, 'renamed/a.ts')));
            assert.equal(tab.relativePath, 'renamed/a.ts');
        } else {
            assert.deepEqual(f.app.state.tabs, []);
        }
    });

    test(`${command} reconciles a case-aliased editor only on a case-insensitive volume`, async (t) => {
        const f = await fixture(t);
        const alias = join(f.folder, 'SOURCE FILE.TS');
        if (!fs.existsSync(alias)) {
            t.skip('The fixture volume is case-sensitive; distinct-case entries are covered separately.');
            return;
        }
        await f.app.openFile(alias, f.root, 'каталог/SOURCE FILE.TS');
        const id = f.app.state.activeTabId;
        const pending = runFileCommand(f.app, f.target, command);
        f.app.answerDialog(command === 'rename' ? 'renamed.ts' : true);
        await pending;
        if (command === 'rename') {
            assert.equal(f.app.state.tabs[0].id, id);
            assert.equal(fs.realpathSync(f.app.state.tabs[0].path), fs.realpathSync(join(f.folder, 'renamed.ts')));
            assert.equal(f.app.state.tabs[0].relativePath, 'каталог/renamed.ts');
        } else {
            assert.deepEqual(f.app.state.tabs, []);
        }
    });
}

for (const command of ['rename', 'delete']) {
    test(
        `${command} ignores a stale editor snapshot when the tab path changes before the response`,
        { timeout: 10000 },
        async (t) => {
            const f = await fixture(t);
            await f.app.openFile(f.file, f.root, 'каталог/source file.ts');
            const id = f.app.state.activeTabId;
            const replacement = join(f.root, 'replacement.ts');
            await writeFile(replacement, 'KEEP_NEW_PATH');
            const entered = Promise.withResolvers();
            const release = Promise.withResolvers();
            t.after(() => release.resolve());
            const method = command === 'rename' ? 'renameEntry' : 'deleteEntry';
            const mutate = f.app.api[method].bind(f.app.api);
            // Delay only the transport response; the real filesystem mutation and captured result have completed.
            f.app.api[method] = async (...args) => {
                const result = await mutate(...args);
                entered.resolve();
                await release.promise;
                return result;
            };
            const pending = runFileCommand(f.app, f.target, command);
            void pending.catch((error) => entered.reject(error));
            f.app.answerDialog(command === 'rename' ? 'renamed.ts' : true);
            await entered.promise;
            f.app.set({
                tabs: f.app.state.tabs.map((tab) => ({ ...tab, path: replacement, relativePath: 'replacement.ts' })),
            });
            release.resolve();
            await pending;
            assert.equal(f.app.state.tabs[0].id, id);
            assert.equal(f.app.state.tabs[0].path, replacement);
            assert.equal(f.app.state.tabs[0].relativePath, 'replacement.ts');
            assert.equal(await readFile(replacement, 'utf8'), 'KEEP_NEW_PATH');
        },
    );
}

test('path helpers collapse segments without escaping drive or UNC roots or interpreting POSIX backslashes', () => {
    for (const [root, path, expected] of [
        ['/repo', '/repo//pkg/../a.ts', 'a.ts'],
        ['/repo', '//repo///./a.ts', 'a.ts'],
        ['C:\\repo', 'C:/repo/pkg/../a.ts', 'a.ts'],
        ['C:/', 'C:/../../a.ts', 'a.ts'],
        ['\\\\server\\share', '//server/share/../../a.ts', 'a.ts'],
        ['/repo', '/repo/literal\\folder/./a.ts', 'literal\\folder/a.ts'],
    ]) {
        assert.equal(relativeFilePath(root, path), expected);
    }
    assert.equal(treePath('C:/../', 'a.ts'), 'C:/a.ts');
    assert.equal(treePath('\\\\server\\share\\..', 'a.ts'), '//server/share/a.ts');
});

test('failed case-only completion and restoration expose the original entry recovery path without overwriting a new source', async (t) => {
    const f = await fixture(t);
    const nativeModule = '\0explorer-native-failure';
    const runtime = await createServer({
        configFile: false,
        server: { middlewareMode: true, hmr: false, ws: false },
        appType: 'custom',
        plugins: [
            {
                name: 'explorer-native-failure',
                enforce: 'pre',
                resolveId(id) {
                    return /\/rename-no-replace\.[jt]s$/.test(id) ? nativeModule : undefined;
                },
                load(id) {
                    if (id !== nativeModule) {
                        return undefined;
                    }
                    // Only the native error boundary is replaced. Stage a real file,
                    // then simulate a completion failure and a concurrently occupied source.
                    return `
                    import { renameSync, writeFileSync } from 'node:fs';
                    export const calls = [];
                    export const completion = new Error('Completion failed');
                    export const restoration = new Error('Source was occupied');
                    export function renameNoReplace(from, to) {
                        calls.push({ from, to });
                        if (calls.length === 1) {
                            renameSync(from, to);
                            return;
                        }
                        if (calls.length === 2) {
                            writeFileSync(calls[0].from, 'CONCURRENT_SOURCE', { flag: 'wx' });
                            throw completion;
                        }
                        throw restoration;
                    }
                `;
                },
            },
        ],
    });
    t.after(() => runtime.close());
    const { renameEntry: renameWithFailures } = await runtime.ssrLoadModule('/src/runtime/files.ts');
    const native = await runtime.ssrLoadModule(nativeModule);
    const destination = join(f.folder, 'Source file.ts');
    let distinctDestination = false;
    try {
        fs.writeFileSync(destination, 'KEEP_DESTINATION', { flag: 'wx' });
        distinctDestination = true;
    } catch (error) {
        if (error.code !== 'EEXIST') {
            throw error;
        }
    }

    assert.throws(
        () => renameWithFailures(f.file, destination),
        (error) => {
            assert.ok(error instanceof AggregateError);
            assert.deepEqual(error.errors, [native.completion, native.restoration]);
            assert.strictEqual(error.cause, native.restoration);
            assert.ok(error.message.includes(native.calls[0].to));
            return true;
        },
    );
    const temporary = join(native.calls[0].to);
    assert.equal(await readFile(temporary, 'utf8'), 'original');
    assert.equal(await readFile(f.file, 'utf8'), 'CONCURRENT_SOURCE');
    const expectedEntries = [temporary.slice(temporary.lastIndexOf('/') + 1), 'source file.ts'];
    if (distinctDestination) {
        assert.equal(await readFile(destination, 'utf8'), 'KEEP_DESTINATION');
        expectedEntries.push('Source file.ts');
    }
    assert.deepEqual((await readdir(f.folder)).sort(), expectedEntries.sort());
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
