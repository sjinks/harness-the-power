import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
    const filesystem = new WorkspaceFilesystem(project, () =>
        (settings.get().externalFolderGrants ?? []).filter(({ workspacePath }) => workspacePath === project),
    );
    const workspace = new Workspace({ filesystem, tools: workspaceToolsConfig() });
    const tools = await createWorkspaceTools(workspace);
    return { project, docs, skills, other, settings, settingsPath, filesystem, context: { workspace }, tools };
}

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
