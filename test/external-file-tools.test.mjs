import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Workspace, createWorkspaceTools } from '@mastra/core/workspace';
import { createExternalFileTools } from '../dist/runtime/external-file-tools.js';
import { WorkspaceFilesystem } from '../dist/runtime/workspace-filesystem.js';
import { workspaceToolsConfig } from '../dist/runtime/tools.js';

async function fixture(t) {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'htp-one-off-files-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const project = join(root, 'project');
    const outside = join(root, 'project-other');
    await mkdir(join(project, 'src'), { recursive: true });
    await mkdir(outside);

    return { root, project, outside };
}

const operations = [
    ['read_external_file', 'view', { offset: 1110, limit: 120 }],
    ['write_external_file', 'write_file', { content: 'external overwrite' }],
    ['edit_external_file', 'edit_file', { old_string: 'private fixture marker', new_string: 'external edit' }],
];

for (const [name, nativeName, args] of operations) {
    for (const relativePath of ['src/project note.txt', 'missing/nested/note.txt']) {
        test(`${name} redirects a project path (${relativePath}) without using host-file access`, async (t) => {
            const { project } = await fixture(t);
            const existing = join(project, 'src', 'project note.txt');
            const path = join(project, relativePath);
            const content = 'first line\n'.repeat(1114) + 'private fixture marker\n';
            await writeFile(existing, content);
            const external = createExternalFileTools(project, assert.fail, async () => true);

            assert.equal(await external[name].requireApproval({ path }), true);
            await assert.rejects(external[name].execute({ path, ...args }, {}), {
                message: `Use the workspace file tool \`${nativeName}\` with workspace-relative path ${JSON.stringify(relativePath)}. External file tools only access host files outside the current workspace.`,
            });
            assert.match(external[name].description, new RegExp(nativeName, 'u'));
            assert.equal(await readFile(existing, 'utf8'), content);

            if (path !== existing) {
                await assert.rejects(readFile(path, 'utf8'), { code: 'ENOENT' });
            }
        });
    }
}

test('the recommended native tools and relative paths are real SDK entry points', async (t) => {
    const { project } = await fixture(t);
    await writeFile(join(project, 'src', 'project note.txt'), 'first line\n'.repeat(1114) + 'private fixture marker\n');
    const workspace = new Workspace({
        filesystem: new WorkspaceFilesystem(project, () => []),
        tools: workspaceToolsConfig(),
    });
    const tools = await createWorkspaceTools(workspace);
    const context = { workspace };
    assert.match(
        await tools.view.execute({ path: 'src/project note.txt', offset: 1110, limit: 120 }, context),
        /private fixture marker/u,
    );
    await tools.write_file.execute({ path: 'src/new.txt', content: 'native write' }, context);
    await tools.edit_file.execute(
        { path: 'src/new.txt', old_string: 'native write', new_string: 'native edit' },
        context,
    );
    assert.equal(await readFile(join(project, 'src', 'new.txt'), 'utf8'), 'native edit');
});

test('outside paths retain per-operation approval, canonical regular-file checks and read-only grant policy', async (t) => {
    const { root, project, outside } = await fixture(t);
    const file = join(outside, 'one off.txt');
    let access = 'write';
    const external = createExternalFileTools(
        project,
        () => [{ workspacePath: project, path: outside, access }],
        async () => true,
    );

    for (const [name] of operations) {
        assert.equal(await external[name].requireApproval({ path: file }), true);
    }

    await external.write_external_file.execute({ path: file, content: 'outside fixture' }, {});
    assert.match(await external.read_external_file.execute({ path: file }, {}), /outside fixture/u);
    await external.edit_external_file.execute(
        { path: file, old_string: 'outside fixture', new_string: 'outside edit' },
        {},
    );
    assert.equal(await readFile(file, 'utf8'), 'outside edit');

    access = 'read';
    assert.match(await external.read_external_file.execute({ path: file }, {}), /outside edit/u);
    await assert.rejects(
        external.write_external_file.execute({ path: file, content: 'denied write' }, {}),
        /read-only grant/u,
    );
    await assert.rejects(
        external.edit_external_file.execute({ path: file, old_string: 'outside edit', new_string: 'denied edit' }, {}),
        /read-only grant/u,
    );

    const alias = join(root, 'alias');
    await symlink(outside, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(
        external.read_external_file.execute({ path: join(alias, 'one off.txt') }, {}),
        /canonical external path/u,
    );
    await assert.rejects(external.read_external_file.execute({ path: outside }, {}), /regular file/u);
    assert.equal(await readFile(file, 'utf8'), 'outside edit');
});
