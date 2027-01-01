import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import { test } from 'node:test';
import { Workspace, createWorkspaceTools } from '@mastra/core/workspace';
import { SettingsStore } from '../dist/runtime/settings.js';
import { workspaceToolsConfig } from '../dist/runtime/tools.js';
import { WorkspaceFilesystem } from '../dist/runtime/workspace-filesystem.js';

async function fixture(t) {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'htp-external-folders-')));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const [project, docs, skills, other] = ['project', 'docs', 'skills', 'other'].map((name) => join(directory, name));
    await Promise.all([project, docs, skills, other].map((path) => mkdir(path)));
    const settingsPath = join(directory, 'settings.json');
    const settings = new SettingsStore(settingsPath);
    const filesystem = new WorkspaceFilesystem(project, () => settings.externalFoldersFor(project));
    const workspace = new Workspace({ filesystem, tools: workspaceToolsConfig() });
    const tools = await createWorkspaceTools(workspace);

    return { project, docs, skills, other, settings, settingsPath, filesystem, context: { workspace }, tools };
}

test('temporary directory access grants live read/write access to every workspace and can be revoked', async (t) => {
    const { project, docs, other, settings, settingsPath, context, tools } = await fixture(t);
    const output = join(docs, 'command-output.txt');
    await writeFile(output, 'build output\n');
    const view = () => tools.view.execute({ path: output }, context);
    const write = () => tools.write_file.execute({ path: output, content: 'updated output\n' }, context);
    const otherFilesystem = new WorkspaceFilesystem(other, () => settings.externalFoldersFor(other));
    const grant = { workspacePath: project, path: docs, access: 'read' };
    assert.equal(settings.get().allowTemporaryDirectoryAccess, false);
    await assert.rejects(view(), { name: 'PermissionError' });
    await assert.rejects(write(), { name: 'PermissionError' });

    settings.update({ externalFolderGrants: [grant], allowTemporaryDirectoryAccess: true }, await realpath(tmpdir()));
    assert.equal(new SettingsStore(settingsPath).get().allowTemporaryDirectoryAccess, true);
    assert.deepEqual(settings.externalFoldersFor(project), [
        { workspacePath: project, path: await realpath(tmpdir()), access: 'write' },
    ]);
    assert.match(await view(), /build output/);
    await write();
    assert.equal(await otherFilesystem.readFile(output, { encoding: 'utf-8' }), 'updated output\n');

    assert.throws(() => settings.update({ allowTemporaryDirectoryAccess: 'false' }), { status: 400 });
    assert.equal(settings.get().allowTemporaryDirectoryAccess, true);
    settings.update({ allowTemporaryDirectoryAccess: false });
    await assert.rejects(otherFilesystem.readFile(output), { name: 'PermissionError' });
    assert.match(await view(), /updated output/);
    await assert.rejects(write(), { name: 'PermissionError' });
});

test('an unavailable temp directory suspends access and preserves the saved preference', async (t) => {
    const { project, docs, settingsPath } = await fixture(t);
    const temp = join(dirname(project), 'temporary');
    const moved = join(dirname(project), 'moved');
    await mkdir(temp);
    const settings = new SettingsStore(settingsPath, temp);
    settings.update({ allowTemporaryDirectoryAccess: true }, temp);
    await rename(temp, moved);

    const reopened = new SettingsStore(settingsPath, temp);
    assert.equal(reopened.get().allowTemporaryDirectoryAccess, true);
    assert.equal(reopened.get().temporaryDirectoryAvailable, false);
    assert.deepEqual(reopened.externalFoldersFor(project), []);
    assert.throws(() => reopened.update({ allowTemporaryDirectoryAccess: true }), { status: 400 });

    reopened.update({ externalFolderGrants: [{ workspacePath: project, path: docs, access: 'read' }] });
    const persisted = JSON.parse(await readFile(settingsPath, 'utf8'));
    assert.equal(persisted.allowTemporaryDirectoryAccess, true);
    assert.equal(Object.hasOwn(persisted, 'temporaryDirectoryAvailable'), false);
    await rename(moved, temp);
    assert.equal(reopened.get().temporaryDirectoryAvailable, true);
    assert.ok(reopened.externalFoldersFor(project).some(({ path, access }) => path === temp && access === 'write'));
});

test('a different canonical temp directory requires renewed approval, including after restart', async (t) => {
    const { project, docs, other, settingsPath } = await fixture(t);
    const temp = join(dirname(project), 'temporary');
    await mkdir(temp);
    const settings = new SettingsStore(settingsPath, temp);
    settings.update({ allowTemporaryDirectoryAccess: true }, temp);
    await rename(temp, join(docs, 'old-temp'));
    const withoutDirectory = new SettingsStore(settingsPath, temp);
    await symlink(other, temp, process.platform === 'win32' ? 'junction' : 'dir');

    for (const store of [settings, withoutDirectory, new SettingsStore(settingsPath, temp)]) {
        assert.equal(store.get().allowTemporaryDirectoryAccess, true);
        assert.equal(store.get().temporaryDirectoryAvailable, false);
        assert.deepEqual(store.externalFoldersFor(project), []);
        assert.throws(() => store.update({ allowTemporaryDirectoryAccess: true }), { status: 400 });
    }

    const reopened = new SettingsStore(settingsPath, temp);
    reopened.update({ allowTemporaryDirectoryAccess: false });
    assert.equal(reopened.get().temporaryDirectoryPath, other);
    assert.throws(() => reopened.update({ allowTemporaryDirectoryAccess: true }, temp), { status: 409 });
    assert.deepEqual(reopened.externalFoldersFor(project), []);
    reopened.update({ allowTemporaryDirectoryAccess: true }, other);
    assert.deepEqual(new SettingsStore(settingsPath, temp).externalFoldersFor(project), [
        { workspacePath: project, path: other, access: 'write' },
    ]);
});

test('filesystem roots cannot be approved for global temp-directory access', async (t) => {
    const { project, settingsPath } = await fixture(t);
    const settings = new SettingsStore(settingsPath, parse(project).root);
    assert.equal(settings.get().temporaryDirectoryAvailable, false);
    assert.throws(() => settings.update({ allowTemporaryDirectoryAccess: true }), { status: 400 });
    assert.deepEqual(settings.externalFoldersFor(project), []);
});

test('a saved preference without an approved path cannot activate a temp grant', async (t) => {
    const { project, docs, settingsPath } = await fixture(t);
    await writeFile(settingsPath, JSON.stringify({ allowTemporaryDirectoryAccess: true }));
    const settings = new SettingsStore(settingsPath, docs);
    assert.equal(settings.get().allowTemporaryDirectoryAccess, true);
    assert.equal(settings.get().temporaryDirectoryAvailable, false);
    assert.deepEqual(settings.externalFoldersFor(project), []);
});

test('file tools read and search granted folders, write only with write access, and respect revocation', async (t) => {
    const { project, docs, skills, other, settings, settingsPath, context, tools } = await fixture(t);
    const reference = join(docs, 'reference.md');
    const skill = join(skills, 'SKILL.md');
    await writeFile(reference, 'orchard reference\n');
    const view = (path) => tools.view.execute({ path }, context);
    await assert.rejects(view(reference), { name: 'PermissionError' });

    const grants = [
        { workspacePath: project, path: docs, access: 'read' },
        { workspacePath: project, path: skills, access: 'write' },
        { workspacePath: other, path: docs, access: 'write' },
    ];

    settings.update({ externalFolderGrants: grants });
    assert.deepEqual(new SettingsStore(settingsPath).get().externalFolderGrants, grants);
    assert.match(await view(reference), /orchard reference/);
    assert.match(await tools.find_files.execute({ path: docs, depth: 1 }, context), /reference\.md/);
    assert.match(await tools.search_content.execute({ path: docs, pattern: 'orchard' }, context), /orchard reference/);

    await assert.rejects(tools.write_file.execute({ path: reference, content: 'overwritten\n' }, context), {
        name: 'PermissionError',
    });
    assert.equal(await readFile(reference, 'utf8'), 'orchard reference\n');
    await tools.write_file.execute({ path: skill, content: '# New skill\n' }, context);
    assert.equal(await readFile(skill, 'utf8'), '# New skill\n');
    settings.update({ externalFolderGrants: grants.slice(1) });
    await assert.rejects(view(reference), { name: 'PermissionError' });
});

test('symlinks cannot extend a grant or make a read-only folder writable', async (t) => {
    const { project, docs, skills, other, settings, filesystem } = await fixture(t);
    const outside = join(other, 'outside.md');
    const reference = join(docs, 'reference.md');
    await writeFile(outside, 'outside\n');
    await writeFile(reference, 'reference\n');
    const symlinkType = process.platform === 'win32' ? 'junction' : 'dir';
    await symlink(other, join(docs, 'escape'), symlinkType);
    await symlink(docs, join(skills, 'read-only'), symlinkType);
    settings.update({
        externalFolderGrants: [
            { workspacePath: project, path: docs, access: 'read' },
            { workspacePath: project, path: skills, access: 'write' },
        ],
    });
    await assert.rejects(filesystem.readFile(join(docs, 'escape', 'outside.md')), { name: 'PermissionError' });
    await assert.rejects(filesystem.writeFile(join(skills, 'read-only', 'reference.md'), 'changed'), {
        name: 'PermissionError',
    });
    assert.equal(await readFile(reference, 'utf8'), 'reference\n');

    await rename(docs, join(other, 'old-docs'));
    await symlink(other, docs, symlinkType);
    await assert.rejects(filesystem.readFile(join(docs, 'outside.md')), { name: 'PermissionError' });
});

test('invalid folder grants leave the previous permissions intact', async (t) => {
    const { project, docs, other, settings } = await fixture(t);
    const grant = { workspacePath: project, path: docs, access: 'read' };
    settings.update({ externalFolderGrants: [grant] });
    const file = join(other, 'file.md');
    await writeFile(file, 'file\n');

    for (const path of ['relative', file, join(other, 'missing')]) {
        assert.throws(() => settings.update({ externalFolderGrants: [{ ...grant, path }] }), { status: 400 });
    }

    assert.deepEqual(settings.get().externalFolderGrants, [grant]);
});

test(
    'Docker namespace wins over absolute paths that overlap the host project',
    { skip: process.platform === 'win32' },
    async (t) => {
        const { project } = await fixture(t);
        // The synthetic mount parent's host path models /workspace and the project
        // models /workspace/project without creating files in a fixed system folder.
        const dockerMount = dirname(project);
        const nested = join(project, 'project');
        await mkdir(nested);
        const hostNotes = join(project, 'notes.txt');
        const nestedNotes = join(nested, 'notes.txt');
        await writeFile(hostNotes, 'host root marker');
        await writeFile(nestedNotes, 'nested container marker');

        const filesystem = new WorkspaceFilesystem(project, () => [], dockerMount);
        const workspace = new Workspace({ filesystem, tools: workspaceToolsConfig() });
        const tools = await createWorkspaceTools(workspace);
        const context = { workspace };
        assert.match(await tools.view.execute({ path: 'notes.txt' }, context), /host root marker/u);
        assert.match(await tools.view.execute({ path: hostNotes }, context), /nested container marker/u);
        assert.equal(filesystem.resolveAbsolutePath(hostNotes), nestedNotes);
        const receipt = await tools.write_file.execute({ path: hostNotes, content: 'updated nested marker' }, context);
        assert.equal(receipt, `Wrote 21 bytes to ${hostNotes}`);
        const reportedPath = receipt.slice('Wrote 21 bytes to '.length);
        assert.match(await tools.view.execute({ path: reportedPath }, context), /updated nested marker/u);
        assert.equal(await readFile(hostNotes, 'utf8'), 'host root marker');
        assert.equal(await readFile(nestedNotes, 'utf8'), 'updated nested marker');

        const unnormalized = `${dockerMount}/project/./notes.txt`;
        const normalizedReceipt = await tools.write_file.execute(
            { path: unnormalized, content: 'canonical marker' },
            context,
        );

        assert.equal(normalizedReceipt, `Wrote 16 bytes to ${unnormalized} (resolved to ${hostNotes})`);
        assert.match(await tools.view.execute({ path: hostNotes }, context), /canonical marker/u);
        const relativeReceipt = await tools.write_file.execute(
            { path: 'notes.txt', content: 'relative root marker' },
            context,
        );

        assert.equal(relativeReceipt, 'Wrote 20 bytes to notes.txt');
        assert.match(await tools.view.execute({ path: 'notes.txt' }, context), /relative root marker/u);

        // Verify the independently shipped CommonJS SDK implementation, not only ESM.
        const { Workspace: CommonWorkspace, createWorkspaceTools: createCommonWorkspaceTools } = createRequire(
            import.meta.url,
        )('@mastra/core/workspace');
        const commonWorkspace = new CommonWorkspace({ filesystem, tools: workspaceToolsConfig() });
        const commonTools = await createCommonWorkspaceTools(commonWorkspace);
        const commonContext = { workspace: commonWorkspace };
        assert.equal(
            await commonTools.write_file.execute({ path: hostNotes, content: 'commonjs marker' }, commonContext),
            `Wrote 15 bytes to ${hostNotes}`,
        );
        assert.match(await commonTools.view.execute({ path: hostNotes }, commonContext), /commonjs marker/u);

        // Internal LSP's host filesystem is distinct from the agent-visible Docker namespace.
        const hostFilesystem = new WorkspaceFilesystem(project, () => []);
        assert.equal(await hostFilesystem.readFile(hostNotes, { encoding: 'utf8' }), 'relative root marker');
        const localWorkspace = new Workspace({ filesystem: hostFilesystem, tools: workspaceToolsConfig() });
        const localTools = await createWorkspaceTools(localWorkspace);
        const localPath = `${project}/./notes.txt`;
        const localReceipt = await localTools.write_file.execute(
            { path: localPath, content: 'local marker' },
            { workspace: localWorkspace },
        );

        assert.equal(localReceipt, `Wrote 12 bytes to ${localPath} (resolved to ${hostNotes})`);
    },
);
