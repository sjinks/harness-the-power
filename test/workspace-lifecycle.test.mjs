import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DockerSandbox } from '@mastra/docker';
import test from 'node:test';
import { AgentController } from '@mastra/core/agent-controller';
import { WorkspaceManager } from '../dist/runtime/workspaces.js';
import { fixture } from './helpers/scripted-workspace.mjs';

test(
    'failed controller rebuild retires old resources, preserves history and supports retry',
    { timeout: 20_000 },
    async (t) => {
        const { runtime, manager, workspace, path, threadId } = await fixture(t);
        const original = workspace.built.controller;
        const generation = workspace.generation;
        const originalInit = AgentController.prototype.init;
        const reached = Promise.withResolvers();
        const release = Promise.withResolvers();
        const retired = t.mock.method(original, 'destroy', original.destroy.bind(original));
        let replacement;
        let fail = true;
        t.mock.method(AgentController.prototype, 'init', async function () {
            await originalInit.call(this);

            if (this.id === workspace.controllerId && fail) {
                replacement = this;
                reached.resolve();
                await release.promise;

                throw new Error('fixture late controller init failure');
            }
        });

        const refresh = manager.refresh(workspace, { force: true });
        const failure = assert.rejects(refresh, /fixture late controller init failure/);

        try {
            await reached.promise;
            assert.throws(() => workspace.built, { status: 409 });
            assert.throws(() => workspace.hooks, { status: 409 });
            assert.equal(workspace.generation, generation);
            assert.equal(retired.mock.callCount(), 1);
            assert.equal(await manager.runScheduledMessage(path, threadId, 'Must not run'), 'busy');
            assert.ok(manager.quick().built.controller);
        } finally {
            release.resolve();
        }

        await failure;
        assert.throws(() => workspace.built, { status: 409 });
        assert.equal(workspace.stale, true);
        assert.equal(runtime.mastra.listAgentControllers()[workspace.controllerId], undefined);
        assert.equal(workspace.generation, generation);

        fail = false;
        const retry = await fetch(`${runtime.url}/htp/workspaces/refresh`, {
            method: 'POST',
            headers: { Authorization: 'Bearer automation-fixture', 'Content-Type': 'application/json' },
            body: JSON.stringify({ path, force: false }),
        });

        assert.equal(retry.status, 200);
        assert.equal((await retry.json()).rebuilt, true);
        assert.equal(workspace.generation, generation + 1);
        assert.equal(workspace.stale, false);
        assert.notEqual(workspace.built.controller, original);
        assert.notEqual(workspace.built.controller, replacement);
        assert.equal(runtime.mastra.listAgentControllers()[workspace.controllerId], workspace.built.controller);
        assert.ok(await WorkspaceManager.resume(workspace, threadId));
        assert.equal(retired.mock.callCount(), 1);

        fail = true;
        await assert.rejects(manager.refresh(workspace, { force: true }), /fixture late controller init failure/);
        await manager.close(path);
        assert.equal(manager.find(path), undefined);
        assert.equal(runtime.mastra.listAgentControllers()[workspace.controllerId], undefined);
        fail = false;
        const reopened = await manager.open(path);
        assert.ok(await WorkspaceManager.resume(reopened, threadId));
    },
);

test(
    'saved folder and Quick Chat history stays readable during and after a failed Quick Chat rebuild',
    { timeout: 20_000 },
    async (t) => {
        const { runtime, manager, workspace, threadId } = await fixture(t);
        const quick = manager.quick();
        const chat = await manager.createSession({ modelId: 'mock/scripted' });
        const memory = await runtime.mastra.getStorage().getStore('memory');

        // Keep the existing history projection: exclude subagent forks and unrelated resources.
        for (const [id, resourceId, metadata] of [
            ['fork', workspace.resourceId, { forkedSubagent: true }],
            ['foreign', 'other-resource', {}],
        ]) {
            await memory.saveThread({
                thread: { id, resourceId, metadata, title: id, createdAt: new Date(), updatedAt: new Date() },
            });
        }

        const history = async () => {
            const response = await fetch(`${runtime.url}/htp/sessions?all=1`, {
                headers: { Authorization: 'Bearer automation-fixture' },
            });

            assert.equal(response.status, 200);

            return (await response.json()).map(({ id }) => id).sort();
        };
        const expected = [threadId, chat.id].sort();
        assert.deepEqual(await history(), expected);
        const originalInit = AgentController.prototype.init;
        const entered = Promise.withResolvers();
        const release = Promise.withResolvers();
        t.mock.method(AgentController.prototype, 'init', async function () {
            await originalInit.call(this);

            if (this.id === quick.controllerId) {
                entered.resolve();
                await release.promise;

                throw new Error('fixture Quick Chat rebuild failure');
            }
        });

        const rebuilding = manager.refresh(quick, { force: true });
        const rejected = assert.rejects(rebuilding, /fixture Quick Chat rebuild failure/);

        try {
            await entered.promise;
            assert.throws(() => quick.built, { status: 409 });
            assert.deepEqual(await history(), expected);
        } finally {
            release.resolve();
            await rejected;
        }

        assert.throws(() => quick.built, { status: 409 });
        assert.deepEqual(await history(), expected);
    },
);

test(
    'equivalent inline hook rewrites preserve the idle workspace Docker sandbox; real edits rebuild it',
    { timeout: 20000 },
    async (t) => {
        t.mock.method(DockerSandbox.prototype, 'start', async () => assert.fail('Unexpected Docker start'));
        t.mock.method(DockerSandbox.prototype, 'destroy', async () => assert.fail('Unexpected Docker destroy'));
        t.mock.method(DockerSandbox.prototype, 'stop', async () => assert.fail('Unexpected Docker stop'));
        const { runtime, manager, workspace, path } = await fixture(t);
        const profile = { id: randomUUID(), name: 'fixture', image: 'node:24-bookworm-slim', mounts: [], env: {} };
        const directory = join(path, '.github', 'copilot');
        await mkdir(directory, { recursive: true });
        const file = join(directory, 'settings.json');
        const write = (entry) => writeFile(file, JSON.stringify({ hooks: { preToolUse: [entry] } }));
        await write({ command: 'echo original', matcher: 'bash' });
        runtime.services.settings.update({
            dockerSandboxes: {
                profiles: [profile],
                assignments: [{ workspacePath: workspace.path, profileId: profile.id }],
            },
        });
        assert.equal(await manager.refresh(workspace), true);
        const generation = workspace.generation;
        const sandbox = workspace.built.workspace.sandbox;
        assert.equal(sandbox.provider, 'docker');
        assert.equal(sandbox.status, 'pending');

        await write({ matcher: 'bash', command: 'echo original' });
        assert.equal(await manager.refresh(workspace), false, 'equivalent reorder must not retire the workspace');
        assert.equal(workspace.generation, generation);
        assert.equal(workspace.built.workspace.sandbox, sandbox);
        assert.equal(sandbox.status, 'pending');

        await write({ matcher: 'bash', command: 'echo changed' });
        assert.equal(await manager.refresh(workspace), true, 'a real hook edit must refresh');
        assert.equal(workspace.generation, generation + 1);
        assert.notEqual(workspace.built.workspace.sandbox, sandbox);

        const http = { type: 'http', url: 'https://hooks.example.com/x' };
        await write({ ...http, headers: { 'X-Trace': 'a', 'X-Project': 'b' } });
        assert.equal(await manager.refresh(workspace), true);
        const headerGeneration = workspace.generation;
        const headerSandbox = workspace.built.workspace.sandbox;

        await write({ ...http, headers: { 'X-Project': 'b', 'X-Trace': 'a' } });
        assert.equal(await manager.refresh(workspace), false, 'distinct header reorder must not retire the workspace');
        assert.equal(workspace.generation, headerGeneration);
        assert.equal(workspace.built.workspace.sandbox, headerSandbox);

        await write({ ...http, headers: { 'X-Trace': 'a', 'X-Project': 'b', 'x-trace': 'c' } });
        assert.equal(await manager.refresh(workspace), true);
        const aliasGeneration = workspace.generation;
        const aliasSandbox = workspace.built.workspace.sandbox;

        await write({ ...http, headers: { 'X-Project': 'b', 'X-Trace': 'a', 'x-trace': 'c' } });
        assert.equal(await manager.refresh(workspace), false, 'moving unrelated header preserves alias order');
        assert.equal(workspace.generation, aliasGeneration);
        assert.equal(workspace.built.workspace.sandbox, aliasSandbox);

        await write({ ...http, headers: { 'X-Project': 'b', 'x-trace': 'c', 'X-Trace': 'a' } });
        assert.equal(await manager.refresh(workspace), true, 'reordering aliases changes the request');
        assert.equal(workspace.generation, aliasGeneration + 1);
        assert.notEqual(workspace.built.workspace.sandbox, aliasSandbox);
    },
);
