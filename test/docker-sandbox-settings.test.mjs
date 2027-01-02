import './helpers/offline-sdk.mjs';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createWorkspaceTools, Workspace } from '@mastra/core/workspace';
import { DockerSandbox } from '@mastra/docker';
import { createDockerSandbox } from '../dist/runtime/docker-sandboxes.js';
import { DockerScratchFilesystem } from '../dist/runtime/docker-scratch/filesystem.js';
import { WorkspaceFilesystem } from '../dist/runtime/workspace-filesystem.js';
import { workspaceToolsConfig } from '../dist/runtime/tools.js';
import { startRuntime } from '../dist/runtime/runtime.js';
import { SettingsStore } from '../dist/runtime/settings.js';
import { WorkspaceManager } from '../dist/runtime/workspaces.js';
import { guardFetch } from './helpers/guarded-fetch.mjs';

const profileId = 'acc23837-bbc5-4101-82be-cb1788811498';
const unavailableSandboxProfile = {
    message: 'This chat’s sandbox profile is unavailable. Choose an available sandbox.',
};

async function fixture(t) {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'htp-docker-sandbox-')));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const workspacePath = join(directory, 'project');
    const assets = join(directory, 'assets');
    await Promise.all([mkdir(assets), mkdir(join(workspacePath, 'src'), { recursive: true })]);
    const profile = {
        id: profileId,
        name: 'Development',
        image: 'node:24-bookworm-slim',
        mounts: [{ source: assets, target: '/assets', readOnly: true }],
        env: { HTP_DOCKER_FIXTURE: 'value=with spaces' },
        memoryMiB: 64,
        cpus: 0.5,
        pidsLimit: 32,
    };
    const configuration = { profiles: [profile], assignments: [{ workspacePath, profileId }] };

    return { directory, workspacePath, assets, profile, configuration };
}

test('Docker profiles and workspace assignments persist and unrelated workspaces use local execution', async (t) => {
    const { directory, workspacePath, profile, configuration } = await fixture(t);
    const file = join(directory, 'settings.json');
    const store = new SettingsStore(file);
    assert.equal(store.dockerSandboxFor(workspacePath), undefined);

    store.update({ dockerSandboxes: configuration });
    const reopened = new SettingsStore(file);
    assert.deepEqual(reopened.dockerSandboxFor(workspacePath), profile);
    assert.equal(reopened.dockerSandboxFor(join(directory, 'other')), undefined);

    reopened.update({ dockerSandboxes: { profiles: [profile], assignments: [] } });
    const unassigned = new SettingsStore(file);
    assert.equal(unassigned.dockerSandboxFor(workspacePath), undefined);
    assert.deepEqual(unassigned.get().dockerSandboxes.profiles, [profile]);
});

test('Invalid Docker profiles and dangling assignments leave saved workspace execution settings intact', async (t) => {
    const { directory, workspacePath, profile, configuration } = await fixture(t);
    const file = join(directory, 'settings.json');
    const settings = new SettingsStore(file);
    settings.update({ dockerSandboxes: configuration });
    const saved = await readFile(file, 'utf8');
    const invalid = [
        { ...configuration, profiles: [] },
        {
            ...configuration,
            profiles: [{ ...profile, mounts: [{ ...profile.mounts[0], target: '/data/../workspace' }] }],
        },
        { ...configuration, profiles: [{ ...profile, cpus: 0 }] },
        { ...configuration, assignments: [...configuration.assignments, ...configuration.assignments] },
    ];

    for (const dockerSandboxes of invalid) {
        assert.throws(() => settings.update({ dockerSandboxes }), { status: 400 });
        assert.deepEqual(settings.dockerSandboxFor(workspacePath), profile);
        assert.equal(await readFile(file, 'utf8'), saved);
    }
});

test('scratch grants follow the selected sandbox without using the host temp directory for Docker', async (t) => {
    const { directory, workspacePath, assets, profile, configuration } = await fixture(t);
    const scratch = join(directory, 'host-marker.txt');
    // The container path is deliberately not a host path; Docker I/O is forbidden by the mocks below.

    const containerTemp = '/tmp';
    const containerFile = `${containerTemp}/container-marker.txt`;
    const workspaceFile = join(workspacePath, 'src', 'marker.txt');
    await writeFile(scratch, 'host-only marker');
    const scratchProject = join(directory, 'scratch-project');
    const scratchSource = join(scratchProject, 'src', 'scratch.ts');
    await mkdir(join(scratchProject, 'src'), { recursive: true });
    await writeFile(join(scratchProject, 'project-marker.json'), '{}');
    await writeFile(scratchSource, 'scratch source marker');
    await writeFile(workspaceFile, 'mounted workspace marker');
    const approvedFile = join(assets, 'read-only.txt');
    await writeFile(approvedFile, 'approved host marker');
    const skill = join(workspacePath, '.agents', 'skills', 'scratch-fixture');
    await mkdir(skill, { recursive: true });
    await writeFile(
        join(skill, 'SKILL.md'),
        '---\nname: scratch-fixture\ndescription: Scratch fixture\n---\nWorkspace skill marker.',
    );
    const externalSkill = join(assets, 'external-fixture');
    await mkdir(externalSkill);
    await writeFile(
        join(externalSkill, 'SKILL.md'),
        '---\nname: external-fixture\ndescription: External fixture\n---\nApproved external skill marker.',
    );
    await symlink(
        externalSkill,
        join(workspacePath, '.agents', 'skills', 'external-fixture'),
        process.platform === 'win32' ? 'junction' : 'dir',
    );

    const env = { HOME: directory, COPILOT_HOME: directory, HTP_MOCK_MODEL: '1' };
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    const unexpectedFetch = [];
    t.mock.method(
        globalThis,
        'fetch',
        guardFetch(fetch, (message) => unexpectedFetch.push(message)),
    );
    t.mock.method(DockerSandbox.prototype, 'start', async () => assert.fail('Unexpected Docker start'));
    t.mock.method(DockerSandbox.prototype, 'destroy', async () => assert.fail('Unexpected Docker destroy'));
    t.mock.method(DockerSandbox.prototype, 'stop', async () => assert.fail('Unexpected Docker stop'));

    let runtime;
    t.after(async () => {
        try {
            await runtime?.shutdown();
        } finally {
            for (const [key, value] of Object.entries(previous)) {
                if (value === undefined) {
                    delete process.env[key];
                } else {
                    process.env[key] = value;
                }
            }
        }

        assert.deepEqual(unexpectedFetch, []);
    });
    runtime = await startRuntime({
        token: 'docker-scratch-fixture',
        testProviderCatalogEnabled: true,
        rendererOrigin: 'http://localhost',
        dataDir: directory,
        appRoot: directory,
    });
    const { settings, workspaces } = runtime.services;
    settings.update(
        {
            dockerSandboxes: configuration,
            allowTemporaryDirectoryAccess: true,
            externalFolderGrants: [{ workspacePath, path: assets, access: 'read' }],
        },
        await realpath(tmpdir()),
    );
    const workspace = await workspaces.open(workspacePath, { trusted: true });
    const defaultChat = await workspaces.createSession({ workspacePath, modelId: 'mock/scripted' });
    const initialGeneration = workspace.generation;
    const initialSandboxId = workspace.built.workspace.sandbox.id;
    // The fixture uses one directory as COPILOT_HOME and the Harness data
    // directory. An unrelated app settings rewrite must not trigger controller
    // reconstruction when another chat is opened.
    settings.update({ allowTemporaryDirectoryAccess: false });
    await workspaces.createSession({ workspacePath, modelId: 'mock/scripted', sandboxProfileId: profile.id });
    assert.equal(workspace.generation, initialGeneration, 'revocation must not rebuild the workspace controller');
    assert.equal(workspace.built.workspace.sandbox.id, initialSandboxId);
    settings.update({ allowTemporaryDirectoryAccess: true }, await realpath(tmpdir()));
    const localChat = await workspaces.createSession({
        workspacePath,
        modelId: 'mock/scripted',
        sandboxProfileId: null,
    });

    assert.equal(workspace.generation, initialGeneration, 'renewing access must not rebuild the workspace controller');
    assert.equal(workspace.built.workspace.sandbox.id, initialSandboxId);

    const resolveTools = async (threadId) => {
        const session = await WorkspaceManager.resume(workspace, threadId);
        const requestContext = await session.machinery.buildRequestContext();
        const tools = await createWorkspaceTools(session.getWorkspace(), { requestContext });

        return { session, tools, context: { requestContext, workspace: session.getWorkspace() } };
    };
    const execute = async (threadId, tool, input) => {
        const { tools, context } = await resolveTools(threadId);

        return tools[tool].execute(input, context);
    };

    assert.match(await execute(localChat.id, 'view', { path: scratch }), /host-only marker/u);
    await assert.rejects(execute(defaultChat.id, 'view', { path: scratch }), { name: 'PermissionError' });
    await assert.rejects(execute(defaultChat.id, 'view', { path: containerFile }), /Docker \/tmp/u);
    await assert.rejects(execute(defaultChat.id, 'write_file', { path: scratch, content: 'do not mutate' }), {
        name: 'PermissionError',
    });

    for (const [tool, input] of [
        ['edit_file', { path: containerFile, old_string: 'old', new_string: 'new' }],
        ['file_info', { path: containerFile }],
        ['find_files', { path: containerTemp }],
        ['delete_path', { path: containerFile }],
        ['mkdir', { path: `${containerTemp}/new-directory` }],
    ]) {
        await assert.rejects(execute(defaultChat.id, tool, input), /Docker \/tmp/u, tool);
    }

    const blockedSearch = await execute(defaultChat.id, 'search_content', { path: containerTemp, pattern: 'marker' });
    assert.match(blockedSearch, /0 matches.*skipped/u);
    assert.doesNotMatch(blockedSearch, /host-only marker/u);
    await assert.rejects(
        execute(defaultChat.id, 'view', { path: '/workspace/../host-marker.txt' }),
        /contained in the Docker workspace/u,
    );
    assert.equal(await readFile(scratch, 'utf8'), 'host-only marker');
    assert.match(await execute(defaultChat.id, 'view', { path: 'src/marker.txt' }), /mounted workspace marker/u);
    assert.match(
        await execute(defaultChat.id, 'view', { path: '/workspace/src/marker.txt' }),
        /mounted workspace marker/u,
    );
    await execute(defaultChat.id, 'write_file', { path: '/workspace/src/marker.txt', content: 'updated workspace' });
    assert.equal(await readFile(workspaceFile, 'utf8'), 'updated workspace');
    assert.match(await execute(defaultChat.id, 'find_files', { path: '/workspace/src' }), /marker\.txt/u);
    assert.match(
        await execute(defaultChat.id, 'search_content', { path: '/workspace/src', pattern: 'updated' }),
        /updated workspace/u,
    );

    const { session, context } = await resolveTools(defaultChat.id);
    const { filesystem } = context.workspace;
    assert.equal(filesystem, undefined, 'chat filesystem is resolved per request');
    const effectiveFilesystem = await context.workspace.resolveFilesystem({ requestContext: context.requestContext });
    assert.equal(await effectiveFilesystem.exists('/workspace/src/marker.txt'), true);
    assert.equal(await effectiveFilesystem.exists(scratch), false);
    const staticWorkspace = workspace.built.workspace;
    const staticFilesystem = await staticWorkspace.resolveFilesystem({ requestContext: context.requestContext });
    assert.equal(staticFilesystem, staticWorkspace.filesystem);
    assert.equal(
        await staticFilesystem.readFile('/workspace/src/marker.txt', { encoding: 'utf8' }),
        'updated workspace',
    );
    await assert.rejects(async () => staticFilesystem.readFile(scratch), { name: 'PermissionError' });
    const rawTools = await staticWorkspace.plainTools();
    assert.match(await rawTools.view.execute({ path: '/workspace/src/marker.txt' }), /updated workspace/u);
    await assert.rejects(rawTools.view.execute({ path: scratch }), { name: 'PermissionError' });
    assert.equal(
        await effectiveFilesystem.readFile('/workspace/src/marker.txt', { encoding: 'utf8' }),
        'updated workspace',
    );

    if (workspaceFile.startsWith(`${containerTemp}/`)) {
        assert.equal(await effectiveFilesystem.exists(workspaceFile), false);
        await assert.rejects(async () => effectiveFilesystem.readFile(workspaceFile), /Docker \/tmp/u);
    }

    // Verify the real SDK LSP manager can still resolve host project markers and content.
    // These pinned SDK methods do not start a language server or sandbox.
    const nativeLsp = workspace.built.workspace.lsp;
    assert.ok(nativeLsp);
    assert.equal(await nativeLsp.resolveRoot(workspaceFile, ['marker.txt']), join(workspacePath, 'src'));
    assert.equal(await nativeLsp.readFileContent(workspaceFile), 'updated workspace');
    // The workspace default is Docker here: its shared LSP manager must not inherit host temp access.
    assert.equal(await nativeLsp.resolveRoot(scratchSource, ['project-marker.json']), workspacePath);
    assert.equal(await nativeLsp.readFileContent(scratchSource), '');
    assert.ok(await context.workspace.skills.has('scratch-fixture'));
    assert.match((await context.workspace.skills.get('scratch-fixture')).instructions, /Workspace skill marker/u);
    assert.match(
        (await context.workspace.skills.get('external-fixture')).instructions,
        /Approved external skill marker/u,
    );

    const diagnosticsCalls = [];
    const inspectionCalls = [];
    t.mock.getter(workspace.built.workspace, 'lsp', () => ({
        root: workspacePath,
        getDiagnosticsMulti: async (path, content) => {
            diagnosticsCalls.push({ path, content });

            return [];
        },
        prepareQuery: async (path, content) => {
            inspectionCalls.push({ path, content });

            return null;
        },
    }));
    const toolsets = await session.machinery.buildToolsets(context.requestContext);
    const controllerTools = Object.assign({}, ...Object.values(toolsets));
    const diagnostics = await controllerTools.lsp_diagnostics.execute(
        { paths: ['/workspace/src/marker.txt', 'src/marker.txt', scratch] },
        context,
    );

    assert.deepEqual(diagnosticsCalls, [
        { path: workspaceFile, content: 'updated workspace' },
        { path: workspaceFile, content: 'updated workspace' },
    ]);
    assert.deepEqual(diagnostics.files[0], { path: '/workspace/src/marker.txt', diagnostics: [] });
    assert.deepEqual(diagnostics.files[1], { path: 'src/marker.txt', diagnostics: [] });
    assert.match(diagnostics.files[2].error, /Permission denied/u);
    const inspect = (path) => execute(defaultChat.id, 'lsp_inspect', { path, line: 1, match: '<<<updated workspace' });

    assert.match((await inspect('/workspace/src/marker.txt')).error, /No language server available/u);
    assert.match((await inspect(scratch)).error, /Could not read file/u);
    assert.deepEqual(inspectionCalls, [{ path: workspaceFile, content: 'updated workspace' }]);

    // The external host wrappers must not bypass the selected Docker workspace
    // mapping for a canonical host project path, even when approval was granted.
    for (const [name, nativeName, args] of [
        ['read_external_file', 'view', {}],
        ['write_external_file', 'write_file', { content: 'do not overwrite' }],
        ['edit_external_file', 'edit_file', { old_string: 'updated workspace', new_string: 'do not edit' }],
    ]) {
        assert.equal(await controllerTools[name].requireApproval({ path: workspaceFile, ...args }), true);
        await assert.rejects(controllerTools[name].execute({ path: workspaceFile, ...args }, context), {
            message: `Use the workspace file tool \`${nativeName}\` with workspace-relative path "src/marker.txt". External file tools only access host files outside the current workspace.`,
        });
    }

    assert.equal(await readFile(workspaceFile, 'utf8'), 'updated workspace');
    assert.match(
        await controllerTools.read_external_file.execute({ path: approvedFile }, context),
        /approved host marker/u,
    );
    assert.equal(await controllerTools.write_external_file.requireApproval({ path: approvedFile }), true);
    await assert.rejects(
        controllerTools.write_external_file.execute({ path: approvedFile, content: 'do not overwrite' }, context),
        /read-only grant/u,
    );
    assert.equal(await readFile(approvedFile, 'utf8'), 'approved host marker');

    const previousLocal = await resolveTools(localChat.id);
    assert.match(await previousLocal.tools.view.execute({ path: scratch }, previousLocal.context), /host-only marker/u);
    assert.equal(
        (await previousLocal.context.workspace.resolveSandbox({ requestContext: previousLocal.context.requestContext }))
            .provider,
        'local',
    );

    await workspaces.setChatSandbox(workspace, localChat.id, profile.id);
    await assert.rejects(
        previousLocal.tools.view.execute({ path: scratch }, previousLocal.context),
        /retired or changed/u,
    );
    await assert.rejects(
        previousLocal.context.workspace.resolveSandbox({ requestContext: previousLocal.context.requestContext }),
        /retired or changed/u,
    );
    await assert.rejects(execute(localChat.id, 'view', { path: scratch }), { name: 'PermissionError' });
    await workspaces.setChatSandbox(workspace, defaultChat.id, null);
    assert.match(await execute(defaultChat.id, 'view', { path: scratch }), /host-only marker/u);

    // A profile that is *not* the workspace default must determine the chat's file namespace.
    settings.update({ dockerSandboxes: { profiles: [profile], assignments: [] } });
    assert.equal(await workspaces.refresh(workspace), true);
    assert.equal(workspace.built.workspace.sandbox.provider, 'local');
    // The real SDK LSP manager must discover the scratch project's own marker when Local is the default.
    const localLsp = workspace.built.workspace.lsp;
    assert.ok(localLsp);
    assert.equal(await localLsp.resolveRoot(scratchSource, ['project-marker.json']), scratchProject);
    assert.equal(await localLsp.readFileContent(scratchSource), 'scratch source marker');
    const inheritedLocal = await workspaces.createSession({ workspacePath, modelId: 'mock/scripted' });
    const siblingLocal = await workspaces.createSession({ workspacePath, modelId: 'mock/scripted' });
    assert.match(await execute(inheritedLocal.id, 'view', { path: scratch }), /host-only marker/u);

    const selectedSandbox = async (threadId) => {
        const { context } = await resolveTools(threadId);

        return (await context.workspace.resolveSandbox({ requestContext: context.requestContext })).provider;
    };

    assert.equal(await selectedSandbox(inheritedLocal.id), 'local');
    const previousInherited = await resolveTools(inheritedLocal.id);
    assert.match(
        await previousInherited.tools.view.execute({ path: scratch }, previousInherited.context),
        /host-only marker/u,
    );
    assert.equal(
        (
            await previousInherited.context.workspace.resolveSandbox({
                requestContext: previousInherited.context.requestContext,
            })
        ).provider,
        'local',
    );

    await workspaces.setChatSandbox(workspace, inheritedLocal.id, profile.id);
    await assert.rejects(
        previousInherited.tools.view.execute({ path: scratch }, previousInherited.context),
        /retired or changed/u,
    );
    await assert.rejects(
        previousInherited.context.workspace.resolveSandbox({
            requestContext: previousInherited.context.requestContext,
        }),
        /retired or changed/u,
    );
    await assert.rejects(
        previousInherited.tools.execute_command.execute({ command: 'echo stale-context' }, previousInherited.context),
        /retired or changed/u,
    );
    assert.match(await execute(siblingLocal.id, 'view', { path: scratch }), /host-only marker/u);
    assert.equal(await selectedSandbox(inheritedLocal.id), 'docker');
    await assert.rejects(execute(inheritedLocal.id, 'view', { path: scratch }), { name: 'PermissionError' });
    await workspaces.setChatSandbox(workspace, inheritedLocal.id, null);
    assert.equal(await selectedSandbox(inheritedLocal.id), 'local');
    assert.match(await execute(inheritedLocal.id, 'view', { path: scratch }), /host-only marker/u);

    settings.update({ allowTemporaryDirectoryAccess: false });
    await assert.rejects(execute(inheritedLocal.id, 'view', { path: scratch }), { name: 'PermissionError' });
    assert.equal(await localLsp.resolveRoot(scratchSource, ['project-marker.json']), workspacePath);
    assert.equal(await localLsp.readFileContent(scratchSource), '');

    // A deleted saved profile cannot silently switch a chat to the host, even
    // when Local is the workspace default. No Docker instance needs to start.
    await workspaces.setChatSandbox(workspace, inheritedLocal.id, profile.id);
    assert.equal(await selectedSandbox(inheritedLocal.id), 'docker');
    settings.update({ dockerSandboxes: { profiles: [], assignments: [] } });
    assert.equal(await workspaces.refresh(workspace), true);
    assert.equal(workspace.built.workspace.sandbox.provider, 'local');

    const command = { command: 'node -p "process.cwd()"', cwd: 'src' };
    await assert.rejects(execute(inheritedLocal.id, 'execute_command', command), unavailableSandboxProfile);
    await assert.rejects(execute(inheritedLocal.id, 'view', { path: 'src/marker.txt' }), unavailableSandboxProfile);
    assert.equal((await execute(siblingLocal.id, 'execute_command', command)).trimEnd(), join(workspacePath, 'src'));

    await workspaces.setChatSandbox(workspace, inheritedLocal.id, 'workspace');
    assert.equal((await execute(inheritedLocal.id, 'execute_command', command)).trimEnd(), join(workspacePath, 'src'));
    assert.match(await execute(inheritedLocal.id, 'view', { path: 'src/marker.txt' }), /updated workspace/u);
});

test(
    'The workspace command tool uses the assigned Docker profile and frees the container when unassigned',
    {
        skip: process.env.HTP_TEST_DOCKER !== '1' && 'Requires local Docker and node:24-bookworm-slim',
        timeout: 60_000,
    },
    async (t) => {
        const { directory, workspacePath, assets, profile, configuration } = await fixture(t);
        await writeFile(join(assets, 'marker.txt'), 'mounted asset');
        const previousCopilotHome = process.env.COPILOT_HOME;
        const previousMockModel = process.env.HTP_MOCK_MODEL;
        const previousOllamaHost = process.env.OLLAMA_HOST;
        process.env.COPILOT_HOME = join(directory, 'copilot-home');
        process.env.HTP_MOCK_MODEL = '1';
        process.env.OLLAMA_HOST = 'http://127.0.0.1:1';
        t.after(() => {
            if (previousCopilotHome === undefined) {
                delete process.env.COPILOT_HOME;
            } else {
                process.env.COPILOT_HOME = previousCopilotHome;
            }

            if (previousMockModel === undefined) {
                delete process.env.HTP_MOCK_MODEL;
            } else {
                process.env.HTP_MOCK_MODEL = previousMockModel;
            }

            if (previousOllamaHost === undefined) {
                delete process.env.OLLAMA_HOST;
            } else {
                process.env.OLLAMA_HOST = previousOllamaHost;
            }
        });
        const runtime = await startRuntime({
            token: 'docker-settings-fixture',
            testProviderCatalogEnabled: true,
            rendererOrigin: 'http://localhost',
            dataDir: directory,
            appRoot: directory,
        });

        t.after(() => runtime.shutdown());
        const { settings, workspaces } = runtime.services;
        const workspace = await workspaces.open(workspacePath);
        assert.equal(workspace.built.workspace.sandbox.provider, 'local');

        settings.update({ dockerSandboxes: configuration });
        assert.equal(await workspaces.refresh(workspace), true);
        const docker = workspace.built.workspace.sandbox;
        const tools = await workspace.built.workspace.plainTools();
        assert.equal(
            await tools.execute_command.execute({
                command: 'pwd && printenv HTP_DOCKER_FIXTURE && cat /assets/marker.txt',
                cwd: 'src',
            }),
            '/workspace/src\nvalue=with spaces\nmounted asset',
        );
        const container = docker.container;
        const { HostConfig, Mounts } = await container.inspect();
        assert.equal(HostConfig.Memory, 67_108_864);
        assert.equal(HostConfig.CpuQuota / HostConfig.CpuPeriod, 0.5);
        assert.equal(HostConfig.PidsLimit, 32);
        assert.equal(Mounts.find(({ Destination }) => Destination === '/assets').RW, false);

        const defaultChat = await workspaces.createSession({ workspacePath, modelId: 'mock/scripted' });
        const localChat = await workspaces.createSession({
            workspacePath,
            modelId: 'mock/scripted',
            permissions: 'allow-all',
            sandboxProfileId: null,
        });
        const chatCommand = async (threadId) => {
            const session = await WorkspaceManager.resume(workspace, threadId);
            const requestContext = await session.machinery.buildRequestContext();
            const tools = await createWorkspaceTools(session.getWorkspace(), { requestContext });

            return (await tools.execute_command.execute({ command: 'pwd', cwd: 'src' }, { requestContext })).trimEnd();
        };

        assert.equal(localChat.sandboxProfileId, null);
        assert.equal(await chatCommand(localChat.id), join(workspacePath, 'src'));
        assert.equal(await chatCommand(defaultChat.id), '/workspace/src');
        await assert.rejects(workspaces.setChatSandbox(workspace, localChat.id, 'unknown'), { status: 400 });
        assert.equal(await chatCommand(localChat.id), join(workspacePath, 'src'));
        await workspaces.setChatSandbox(workspace, localChat.id, profile.id);
        const nativeSession = await WorkspaceManager.resume(workspace, localChat.id);
        const chatDocker = await nativeSession.getWorkspace().resolveSandbox({
            requestContext: await nativeSession.machinery.buildRequestContext(),
        });

        assert.equal(chatDocker.status, 'pending');
        await nativeSession.sendMessage({ content: '[mock:generic-command]', untilIdle: true });
        assert.equal(chatDocker.status, 'running', 'a fresh subagent command starts the chat-owned Docker sandbox');
        await nativeSession.sendMessage({ content: '[mock:command]', untilIdle: true });
        assert.equal((await chatDocker.container.inspect()).State.Running, true);
        assert.equal(await chatCommand(localChat.id), '/workspace/src');
        await workspaces.setChatSandbox(workspace, defaultChat.id, null);
        assert.equal(await chatCommand(defaultChat.id), join(workspacePath, 'src'));
        assert.equal(await chatCommand(localChat.id), '/workspace/src');
        await workspaces.setChatSandbox(workspace, defaultChat.id, 'workspace');
        assert.equal(await chatCommand(defaultChat.id), '/workspace/src');

        settings.update({ dockerSandboxes: { profiles: [profile], assignments: [] } });
        assert.equal(await workspaces.refresh(workspace), true);
        assert.equal(workspace.built.workspace.sandbox.provider, 'local');
        await assert.rejects(container.inspect(), { statusCode: 404 });
        assert.equal(await chatCommand(localChat.id), '/workspace/src');
        assert.equal(await chatCommand(defaultChat.id), join(workspacePath, 'src'));

        settings.update({ dockerSandboxes: { profiles: [], assignments: [] } });
        assert.equal(await workspaces.refresh(workspace), true);
        await assert.rejects(() => chatCommand(localChat.id), unavailableSandboxProfile);
        await workspaces.setChatSandbox(workspace, localChat.id, 'workspace');
        assert.equal(await chatCommand(localChat.id), join(workspacePath, 'src'));

        settings.update({ dockerSandboxes: configuration });
        await workspaces.refresh(workspace);
        assert.equal(await chatCommand(localChat.id), '/workspace/src');
        const beforeClose = workspace.built.workspace.sandbox.container;
        const teardownEntered = Promise.withResolvers();
        const finishTeardown = Promise.withResolvers();
        const originalDestroy = workspace.built.workspace.destroy.bind(workspace.built.workspace);
        t.mock.method(workspace.built.workspace, 'destroy', async () => {
            teardownEntered.resolve();
            await finishTeardown.promise;
            await originalDestroy();
        });
        const closing = workspaces.close(workspacePath);
        await teardownEntered.promise;
        const reopening = workspaces.open(workspacePath);

        try {
            // A parallel open must wait for the old controller and Docker container to finish disposal.
            assert.equal(
                await Promise.race([
                    reopening.then(() => 'opened'),
                    workspaces.close(workspacePath).then(() => 'closed'),
                    setImmediate('waiting'),
                ]),
                'waiting',
            );
        } finally {
            finishTeardown.resolve();
        }

        await closing;
        const reopened = await reopening;
        await assert.rejects(beforeClose.inspect(), { statusCode: 404 });
        const restored = await WorkspaceManager.resume(reopened, localChat.id);
        const requestContext = await restored.machinery.buildRequestContext();
        const reopenedTools = await createWorkspaceTools(restored.getWorkspace(), { requestContext });
        assert.equal(
            (await reopenedTools.execute_command.execute({ command: 'pwd' }, { requestContext })).trimEnd(),
            '/workspace',
        );
        const workspaceContainer = reopened.built.workspace.sandbox.container;
        await workspaces.setChatSandbox(reopened, localChat.id, profile.id);
        const chatContext = await restored.machinery.buildRequestContext();
        await reopenedTools.execute_command.execute({ command: 'pwd' }, { requestContext: chatContext });
        const override = await restored.getWorkspace().resolveSandbox({ requestContext: chatContext });
        const overrideContainer = override.container;
        await runtime.shutdown();
        await assert.rejects(workspaceContainer.inspect(), { statusCode: 404 });
        await assert.rejects(overrideContainer.inspect(), { statusCode: 404 });
    },
);

test(
    'Docker scratch file tools and commands share the selected container, obey revocation and reject unsafe files',
    {
        skip: process.env.HTP_TEST_DOCKER !== '1' && 'Requires local Docker and node:24-bookworm-slim',
        timeout: 120_000,
    },
    async (t) => {
        const { directory, workspacePath, profile } = await fixture(t);
        const configured = { ...profile, memoryMiB: 256, pidsLimit: 64 };
        const hostScratch = join(directory, 'host-marker.txt');
        const projectMarker = join(workspacePath, 'src', 'marker.txt');
        await writeFile(hostScratch, 'host marker');
        await writeFile(projectMarker, 'project marker');
        const env = {
            HOME: directory,
            COPILOT_HOME: directory,
            HTP_MOCK_MODEL: '1',
            OLLAMA_HOST: 'http://127.0.0.1:1',
        };
        const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
        Object.assign(process.env, env);
        const unexpectedFetch = [];
        t.mock.method(
            globalThis,
            'fetch',
            guardFetch(fetch, (message) => unexpectedFetch.push(message)),
        );
        let runtime;
        t.after(async () => {
            try {
                await runtime?.shutdown();
            } finally {
                for (const [key, value] of Object.entries(previous)) {
                    if (value === undefined) delete process.env[key];
                    else process.env[key] = value;
                }
            }

            assert.deepEqual(unexpectedFetch, []);
        });
        runtime = await startRuntime({
            token: 'docker-native-scratch-fixture',
            testProviderCatalogEnabled: true,
            rendererOrigin: 'http://localhost',
            dataDir: directory,
            appRoot: directory,
        });
        const { settings, workspaces } = runtime.services;
        const hostTemp = await realpath(tmpdir());
        settings.update(
            {
                dockerSandboxes: { profiles: [configured], assignments: [{ workspacePath, profileId: configured.id }] },
                allowTemporaryDirectoryAccess: true,
            },
            hostTemp,
        );
        const workspace = await workspaces.open(workspacePath, { trusted: true });
        const inherited = await workspaces.createSession({ workspacePath, modelId: 'mock/scripted' });
        const inheritedSandboxId = workspace.built.workspace.sandbox.id;
        let phase = 'command creates scratch file';
        const execute = async (threadId, name, input) => {
            const session = await WorkspaceManager.resume(workspace, threadId);
            const requestContext = await session.machinery.buildRequestContext();
            const toolWorkspace = session.getWorkspace();
            const tools = await createWorkspaceTools(toolWorkspace, { requestContext });
            const sandbox = await toolWorkspace.resolveSandbox({ requestContext });

            if (threadId === inherited.id) {
                assert.equal(sandbox.id, inheritedSandboxId, `${phase}: inherited sandbox identity changed`);
            }

            try {
                return await tools[name].execute(input, { requestContext, workspace: toolWorkspace });
            } catch (error) {
                // The CI dot reporter omits the async caller below helper errors.
                // Preserve the error type/code for expected denial assertions.
                if (error instanceof Error) {
                    error.message = `${phase} / ${name} (sandbox ${sandbox.id}): ${error.message}`;
                }

                throw error;
            }
        };
        const scratch = '/htp-scratch';
        const file = `${scratch}/notes.txt`;
        const command = (text) => execute(inherited.id, 'execute_command', { command: text });
        const call = (name, input) => execute(inherited.id, name, input);

        assert.equal((await command('printenv TMPDIR')).trim(), scratch);
        assert.equal(
            (await command('printf "command marker" > "$TMPDIR/notes.txt" && cat "$TMPDIR/notes.txt"')).trim(),
            'command marker',
            'shell creates and reads the file in its selected container',
        );
        phase = 'native view of command-created file';
        assert.match(await call('view', { path: file }), /command marker/u);
        phase = 'native write and edit';
        const receipt = await call('write_file', { path: file, content: 'native marker' });
        assert.equal(receipt, `Wrote 13 bytes to ${file}`);
        assert.equal((await command('cat "$TMPDIR/notes.txt"')).trim(), 'native marker');
        await command('chmod 664 "$TMPDIR/notes.txt"');
        await call('edit_file', { path: file, old_string: 'native marker', new_string: 'edited marker' });
        assert.equal((await command('stat -c %a "$TMPDIR/notes.txt"')).trim(), '664');
        assert.equal((await command('cat "$TMPDIR/notes.txt"')).trim(), 'edited marker');
        assert.match(await call('find_files', { path: scratch }), /notes\.txt/u);
        assert.match(await call('search_content', { path: scratch, pattern: 'edited' }), /edited marker/u);
        assert.match(await call('file_info', { path: file }), /Type: file/u);
        phase = 'native directory creation and removal';
        await call('mkdir', { path: `${scratch}/sub`, recursive: true });
        await call('write_file', { path: `${scratch}/sub/temporary`, content: 'temporary' });
        await call('delete_path', { path: `${scratch}/sub`, recursive: true });
        await assert.rejects(call('view', { path: `${scratch}/sub/temporary` }), { name: 'FileNotFoundError' });
        phase = 'literal tmp and namespace boundary';
        await command('printf "literal tmp marker" > /tmp/htp-literal-marker');
        const containerTemp = '/tmp';
        const literalTmp = `${containerTemp}/htp-literal-marker`;
        await assert.rejects(call('view', { path: literalTmp }), /Docker \/tmp/u);
        await assert.rejects(call('view', { path: hostScratch }), { name: 'PermissionError' });
        await assert.rejects(call('view', { path: `${scratch}/../workspace/src/marker.txt` }), /canonical path/u);

        phase = 'unsafe entry rejection';
        assert.equal(
            (
                await command(
                    'ln -s /workspace/src/marker.txt "$TMPDIR/link" && mkdir "$TMPDIR/dir" && ln -s /workspace "$TMPDIR/dir/linked" && mkfifo "$TMPDIR/fifo" && ln "$TMPDIR/notes.txt" "$TMPDIR/hardlink" && printf created',
                )
            ).trim(),
            'created',
        );

        for (const path of [
            `${scratch}/link`,
            `${scratch}/dir/linked/src/marker.txt`,
            `${scratch}/fifo`,
            `${scratch}/hardlink`,
        ]) {
            await assert.rejects(call('view', { path }), { name: 'PermissionError' });
            await assert.rejects(call('write_file', { path, content: 'unsafe' }), { name: 'PermissionError' });
            await assert.rejects(call('delete_path', { path }), { name: 'PermissionError' });
        }

        assert.equal(await readFile(projectMarker, 'utf8'), 'project marker');
        assert.equal(await readFile(hostScratch, 'utf8'), 'host marker');
        phase = 'cleanup of unsafe entries';
        assert.equal(
            (
                await command(
                    'rm -f "$TMPDIR/link" "$TMPDIR/dir/linked" "$TMPDIR/fifo" "$TMPDIR/hardlink" && cat "$TMPDIR/notes.txt"',
                )
            ).trim(),
            'edited marker',
        );
        const { HostConfig } = await workspace.built.workspace.sandbox.container.inspect();
        assert.match(HostConfig.Tmpfs[scratch], /nodev/u);

        phase = 'live revoke';
        settings.update({ allowTemporaryDirectoryAccess: false });
        await assert.rejects(call('view', { path: file }), /enable temporary directory access/u);
        assert.equal((await command('cat "$TMPDIR/notes.txt"')).trim(), 'edited marker');
        phase = 'disabled-at-creation sandbox';
        const disabledAtCreation = await workspaces.createSession({
            workspacePath,
            modelId: 'mock/scripted',
            sandboxProfileId: configured.id,
        });
        const disabledCommand = (text) => execute(disabledAtCreation.id, 'execute_command', { command: text });
        const existingTemp = (await disabledCommand('printf "TMPDIR=%s" "${TMPDIR-}"')).trim();
        assert.notEqual(existingTemp, `TMPDIR=${scratch}`);
        await assert.rejects(
            execute(disabledAtCreation.id, 'view', { path: file }),
            /enable temporary directory access/u,
        );
        phase = 'enable while disabled-at-creation sandbox is running';
        settings.update({ allowTemporaryDirectoryAccess: true }, hostTemp);
        assert.equal((await disabledCommand('printf "TMPDIR=%s" "${TMPDIR-}"')).trim(), existingTemp);
        await execute(disabledAtCreation.id, 'write_file', { path: file, content: 'enabled later' });
        assert.equal((await disabledCommand('cat /htp-scratch/notes.txt')).trim(), 'enabled later');
        phase = 'inherited scratch survives second sandbox and live grant';
        assert.equal((await command('cat "$TMPDIR/notes.txt"')).trim(), 'edited marker');
        assert.match(await call('view', { path: file }), /edited marker/u);

        phase = 'new explicit sandbox isolation';
        const explicit = await workspaces.createSession({
            workspacePath,
            modelId: 'mock/scripted',
            sandboxProfileId: configured.id,
        });

        await assert.rejects(execute(explicit.id, 'view', { path: file }), { name: 'FileNotFoundError' });
        await execute(explicit.id, 'write_file', { path: file, content: 'separate container marker' });
        phase = 'explicit scratch does not alter inherited scratch';
        assert.equal((await command('cat "$TMPDIR/notes.txt"')).trim(), 'edited marker');
        assert.match(await call('view', { path: file }), /edited marker/u);
        const explicitSession = await WorkspaceManager.resume(workspace, explicit.id);
        phase = 'delegated native file tools share their explicit parent sandbox';
        const delegatedFile = `${scratch}/delegated.txt`;
        const delegatedEvents = [];
        const unsubscribe = explicitSession.subscribe((event) => delegatedEvents.push(event));

        try {
            await explicitSession.sendMessage({ content: '[mock:generic-scratch-io] /htp-scratch', untilIdle: true });
        } finally {
            unsubscribe();
        }

        const completed = delegatedEvents.filter(
            (event) => event.type === 'subagent_tool_end' && event.agentType === 'generic',
        );

        assert.deepEqual(
            completed.map(({ subToolName, isError }) => [subToolName, isError]),
            [
                ['view', false],
                ['write_file', false],
            ],
        );
        assert.match(
            await execute(explicit.id, 'view', { path: delegatedFile }),
            /delegated scratch from separate container marker/u,
        );
        await assert.rejects(call('view', { path: delegatedFile }), { name: 'FileNotFoundError' });
        await assert.rejects(execute(disabledAtCreation.id, 'view', { path: delegatedFile }), {
            name: 'FileNotFoundError',
        });

        phase = 'delegated native view must not fall back to a sibling with the same profile';
        const missing = await workspaces.createSession({
            workspacePath,
            modelId: 'mock/scripted',
            sandboxProfileId: configured.id,
        });

        await assert.rejects(execute(missing.id, 'view', { path: file }), { name: 'FileNotFoundError' });
        const missingSession = await WorkspaceManager.resume(workspace, missing.id);
        const missingEvents = [];
        const stopMissing = missingSession.subscribe((event) => missingEvents.push(event));

        try {
            await missingSession.sendMessage({ content: '[mock:generic-scratch-io] /htp-scratch', untilIdle: true });
        } finally {
            stopMissing();
        }

        const missingCompleted = missingEvents.filter(
            (event) => event.type === 'subagent_tool_end' && event.agentType === 'generic',
        );

        assert.deepEqual(
            missingCompleted.map(({ subToolName, isError }) => [subToolName, isError]),
            [['view', true]],
        );
        assert.match(missingCompleted[0].subToolResult, /File not found/i);
        await assert.rejects(execute(missing.id, 'view', { path: delegatedFile }), { name: 'FileNotFoundError' });
        assert.match(await execute(explicit.id, 'view', { path: file }), /separate container marker/u);
        assert.match(
            await execute(explicit.id, 'view', { path: delegatedFile }),
            /delegated scratch from separate container marker/u,
        );
        const explicitContext = await explicitSession.machinery.buildRequestContext();
        const explicitSandbox = await explicitSession
            .getWorkspace()
            .resolveSandbox({ requestContext: explicitContext });
        const oldContainer = explicitSandbox.container;
        phase = 'explicit scratch destroyed on local switch';
        await workspaces.setChatSandbox(workspace, explicit.id, null);
        await assert.rejects(oldContainer.inspect(), { statusCode: 404 });
        assert.match(await execute(explicit.id, 'view', { path: hostScratch }), /host marker/u);
        phase = 'fresh explicit sandbox after local switch';
        await workspaces.setChatSandbox(workspace, explicit.id, configured.id);
        await assert.rejects(execute(explicit.id, 'view', { path: file }), { name: 'FileNotFoundError' });
    },
);

test(
    'Docker scratch works in a non-root Node image and preserves a custom TMPDIR',
    {
        skip: process.env.HTP_TEST_DOCKER !== '1' && 'Requires local Docker and node:24-bookworm-slim',
        timeout: 180_000,
    },
    async (t) => {
        const { workspacePath, profile } = await fixture(t);
        const image = `htp-scratch-nonroot-${randomUUID()}`;
        // eslint-disable-next-line sonarjs/no-os-command-from-path
        const built = spawnSync('docker', ['build', '--pull=false', '-t', image, '-'], {
            input: 'FROM node:24-bookworm-slim\nUSER node\n',
            encoding: 'utf8',
            timeout: 120_000,
        });

        assert.equal(built.status, 0, built.stderr);
        const sandbox = createDockerSandbox(
            workspacePath,
            {
                ...profile,
                image,
                memoryMiB: 256,
                env: { TMPDIR: '/tmp' },
            },
            true,
        );

        t.after(async () => {
            try {
                await sandbox._destroy();
            } finally {
                // eslint-disable-next-line sonarjs/no-os-command-from-path
                spawnSync('docker', ['image', 'rm', '-f', image], { encoding: 'utf8', timeout: 30_000 });
            }
        });
        const filesystem = new WorkspaceFilesystem(
            workspacePath,
            () => [],
            '/workspace',
            new DockerScratchFilesystem(sandbox, sandbox.scratchProvisioned, () => true),
        );
        const workspace = new Workspace({ filesystem, sandbox, tools: workspaceToolsConfig() });
        const tools = await createWorkspaceTools(workspace);
        const context = { workspace };
        const command = async (text) => (await tools.execute_command.execute({ command: text }, context)).trim();
        assert.notEqual(await command('id -u'), '0');
        assert.equal(await command('printenv TMPDIR'), '/tmp');
        assert.equal(
            await tools.write_file.execute({ path: '/htp-scratch/user.txt', content: 'non-root marker' }, context),
            'Wrote 15 bytes to /htp-scratch/user.txt',
        );
        assert.equal(await command('cat /htp-scratch/user.txt'), 'non-root marker');
        await command('printf "command-side marker" > /htp-scratch/user.txt');
        assert.match(await tools.view.execute({ path: '/htp-scratch/user.txt' }, context), /command-side marker/u);
    },
);

/* eslint-disable sonarjs/publicly-writable-directories -- These literal paths are deliberately confined to disposable Docker test containers. */
test(
    'private /tmp anonymous Docker volume preserves image content and shares hardcoded shell paths with native tools',
    {
        skip: process.env.HTP_TEST_DOCKER !== '1' && 'Requires local Docker and node:24-bookworm-slim',
        timeout: 180_000,
    },
    async (t) => {
        const { workspacePath, profile, directory } = await fixture(t);
        const image = `htp-private-tmp-${randomUUID()}`;
        // Copy-up must preserve the image's existing executable and non-root permissions.
        // eslint-disable-next-line sonarjs/no-os-command-from-path
        const built = spawnSync('docker', ['build', '--pull=false', '-t', image, '-'], {
            input: 'FROM node:24-bookworm-slim\nRUN printf "#!/bin/sh\\necho image-marker\\n" > /tmp/htp-image-fixture && chmod 755 /tmp/htp-image-fixture\nUSER node\n',
            encoding: 'utf8',
            timeout: 120_000,
        });

        assert.equal(built.status, 0, built.stderr);
        const sandboxes = [];
        t.after(async () => {
            try {
                await Promise.all(sandboxes.map((sandbox) => sandbox._destroy()));
            } finally {
                // eslint-disable-next-line sonarjs/no-os-command-from-path
                spawnSync('docker', ['image', 'rm', '-f', image], { encoding: 'utf8', timeout: 30_000 });
            }
        });
        const settings = { ...profile, image, memoryMiB: 256, privateTmpVolume: true, env: { TMPDIR: '/tmp' } };
        let enabled = true;
        const makeWorkspace = (configured = settings) => {
            const sandbox = createDockerSandbox(workspacePath, configured, true);
            sandboxes.push(sandbox);
            const filesystem = new WorkspaceFilesystem(
                workspacePath,
                () => [],
                '/workspace',
                new DockerScratchFilesystem(
                    sandbox,
                    sandbox.scratchProvisioned,
                    () => enabled,
                    sandbox.privateTmpProvisioned,
                ),
            );
            const workspace = new Workspace({ filesystem, sandbox, tools: workspaceToolsConfig() });

            return { sandbox, workspace, filesystem };
        };
        const first = makeWorkspace();
        const other = makeWorkspace();
        const tools = await createWorkspaceTools(first.workspace);
        const otherTools = await createWorkspaceTools(other.workspace);
        const context = { workspace: first.workspace };
        const command = async (text) => (await tools.execute_command.execute({ command: text }, context)).trim();
        const file = '/tmp/replace_block2.py';
        assert.notEqual(await command('id -u'), '0');
        assert.equal(await command('printenv TMPDIR'), '/tmp');
        assert.equal(await command('/tmp/htp-image-fixture'), 'image-marker');

        try {
            assert.match(await tools.view.execute({ path: '/tmp/htp-image-fixture' }, context), /image-marker/u);
        } catch (error) {
            if (error instanceof Error) {
                error.message = `non-root image-copy-up native view: ${error.message}`;
            }

            throw error;
        }

        // Literal path, not TMPDIR: reproduces the reported agent workflow.
        assert.equal(
            await command("cat > /tmp/replace_block2.py <<'EOF'\ncommand fixture\nEOF\ncat /tmp/replace_block2.py"),
            'command fixture',
        );
        assert.match(await tools.view.execute({ path: file }, context), /command fixture/u);
        await tools.edit_file.execute(
            { path: file, old_string: 'command fixture', new_string: 'native edit' },
            context,
        );
        assert.equal(await command('cat /tmp/replace_block2.py'), 'native edit');
        assert.equal(
            await tools.write_file.execute({ path: file, content: 'native write' }, context),
            'Wrote 12 bytes to /tmp/replace_block2.py',
        );
        assert.equal(await command('cat /tmp/replace_block2.py'), 'native write');
        await tools.write_file.execute({ path: '/htp-scratch/still-works.txt', content: 'old scratch' }, context);
        assert.equal(await command('cat /htp-scratch/still-works.txt'), 'old scratch');
        assert.match(await tools.find_files.execute({ path: '/tmp' }, context), /replace_block2\.py/u);
        assert.match(await tools.file_info.execute({ path: file }, context), /Type: file/u);
        const hostFile = join(directory, 'host-only');
        await writeFile(hostFile, 'host-only marker');
        await assert.rejects(tools.view.execute({ path: hostFile }, context), { name: 'FileNotFoundError' });
        assert.equal(await readFile(hostFile, 'utf8'), 'host-only marker');
        await assert.rejects(tools.view.execute({ path: '/tmp/../workspace/marker' }, context), /canonical path/u);
        await command(
            'ln -s /workspace /tmp/htp-link && mkfifo /tmp/htp-fifo && ln /tmp/replace_block2.py /tmp/htp-hardlink',
        );

        for (const unsafe of ['/tmp/htp-link', '/tmp/htp-fifo', '/tmp/htp-hardlink']) {
            await assert.rejects(tools.view.execute({ path: unsafe }, context), { name: 'PermissionError' });
            await assert.rejects(tools.write_file.execute({ path: unsafe, content: 'unsafe' }, context), {
                name: 'PermissionError',
            });
        }

        await command('rm /tmp/htp-link /tmp/htp-fifo /tmp/htp-hardlink');
        enabled = false;
        await assert.rejects(tools.view.execute({ path: file }, context), /enable temporary/u);
        assert.equal(await command('cat /tmp/replace_block2.py'), 'native write');
        enabled = true;
        assert.match(await tools.view.execute({ path: file }, context), /native write/u);
        await assert.rejects(otherTools.view.execute({ path: file }, { workspace: other.workspace }), {
            name: 'FileNotFoundError',
        });
        const mount = (await first.sandbox.container.inspect()).Mounts.find(
            ({ Destination }) => Destination === '/tmp',
        );
        const sibling = (await other.sandbox.container.inspect()).Mounts.find(
            ({ Destination }) => Destination === '/tmp',
        );

        assert.equal(mount.Type, 'volume');
        assert.equal(mount.Driver, 'local');
        assert.notEqual(mount.Name, sibling.Name);
        // A normal stop retains the volume, a later start can reopen the same file.
        await first.sandbox._stop();
        assert.match(await tools.view.execute({ path: file }, context), /native write/u);
        const oldContainer = first.sandbox.container;
        first.filesystem.revokeDockerScratch();
        await first.sandbox._destroy();
        await assert.rejects(oldContainer.inspect(), { statusCode: 404 });
        // Docker destroy({v:true}) must remove the anonymous volume rather than leak a named volume.
        // eslint-disable-next-line sonarjs/no-os-command-from-path
        const removed = spawnSync('docker', ['volume', 'inspect', mount.Name], { encoding: 'utf8', timeout: 30_000 });
        assert.notEqual(removed.status, 0);
        assert.match(removed.stderr, /no such volume|not found/iu);
        // eslint-disable-next-line sonarjs/no-os-command-from-path
        const retained = spawnSync('docker', ['volume', 'inspect', sibling.Name], {
            encoding: 'utf8',
            timeout: 30_000,
        });

        assert.equal(retained.status, 0, retained.stderr);

        // Root image with no explicit TMPDIR keeps its image environment; literal
        // /tmp operations do not depend on a profile-provided environment value.
        const rootSandbox = makeWorkspace({ ...profile, memoryMiB: 256, privateTmpVolume: true });
        const rootTools = await createWorkspaceTools(rootSandbox.workspace);
        const rootContext = { workspace: rootSandbox.workspace };
        const rootCommand = async (text) =>
            (await rootTools.execute_command.execute({ command: text }, rootContext)).trim();

        assert.equal(await rootCommand('id -u'), '0');
        assert.notEqual(await rootCommand('printf "%s" "${TMPDIR-}"'), '/htp-scratch');
        await rootCommand('printf root-marker > /tmp/root-marker');
        assert.match(await rootTools.view.execute({ path: '/tmp/root-marker' }, rootContext), /root-marker/u);
        await rootTools.edit_file.execute(
            { path: '/tmp/root-marker', old_string: 'root-marker', new_string: 'root-edit' },
            rootContext,
        );
        assert.equal(await rootCommand('cat /tmp/root-marker'), 'root-edit');
    },
);

/* eslint-enable sonarjs/publicly-writable-directories */
