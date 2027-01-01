import assert from 'node:assert/strict';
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
