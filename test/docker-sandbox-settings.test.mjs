import './helpers/offline-sdk.mjs';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createWorkspaceTools } from '@mastra/core/workspace';
import { startRuntime } from '../dist/runtime/runtime.js';
import { SettingsStore } from '../dist/runtime/settings.js';
import { WorkspaceManager } from '../dist/runtime/workspaces.js';

const profileId = 'acc23837-bbc5-4101-82be-cb1788811498';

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
        await assert.rejects(() => chatCommand(localChat.id), /Docker profile is unavailable/u);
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
