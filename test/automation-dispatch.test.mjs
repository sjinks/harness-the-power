import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startRuntime } from '../dist/runtime/runtime.js';
import { AUTOMATION_WORKFLOW_ID } from '../dist/runtime/automations.js';
import { guardFetch } from './helpers/guarded-fetch.mjs';

async function fixture(t) {
    const directory = await mkdtemp(join(tmpdir(), 'htp-automation-dispatch-'));
    const path = join(directory, 'workspace');
    await mkdir(path);
    const env = {
        HOME: directory,
        COPILOT_HOME: directory,
        HTP_MOCK_MODEL: '1',
        OLLAMA_HOST: 'http://127.0.0.1:1',
    };
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    const unexpected = [];
    t.mock.method(
        globalThis,
        'fetch',
        guardFetch(globalThis.fetch, (message) => unexpected.push(message)),
    );
    let runtime;
    t.after(async () => {
        try {
            await runtime?.shutdown();
            assert.deepEqual(unexpected, []);
        } finally {
            await rm(directory, { recursive: true, force: true });

            for (const [key, value] of Object.entries(previous)) {
                if (value === undefined) {
                    delete process.env[key];
                } else {
                    process.env[key] = value;
                }
            }
        }
    });
    runtime = await startRuntime({
        token: 'automation-fixture',
        rendererOrigin: 'http://localhost',
        dataDir: directory,
        appRoot: directory,
        testProviderCatalogEnabled: true,
    });
    const manager = runtime.services.workspaces;
    const workspace = await manager.open(path, { trusted: true });
    const created = await manager.createSession({ workspacePath: path, modelId: 'mock/scripted' });
    const session = await workspace.built.controller.getSession(created.id);
    assert.ok(session);

    return { runtime, manager, workspace, path, session, threadId: created.id };
}

async function eventually(check) {
    for (let attempt = 0; attempt < 200; attempt += 1) {
        if (await check()) {
            return;
        }

        await delay(25);
    }

    assert.fail('Timed out waiting for dispatch');
}

test(
    'scheduled dispatch waits for settlement, skips busy turns and uses the common generation',
    { timeout: 15_000 },
    async (t) => {
        const { manager, workspace, path, session, threadId } = await fixture(t);
        let release;
        let admitted;
        const entered = new Promise((resolve) => {
            admitted = resolve;
        });
        const blocked = new Promise((resolve) => {
            release = resolve;
        });
        let nativeCalls = 0;
        t.mock.method(session, 'sendMessage', async () => {
            nativeCalls += 1;
            admitted();
            await blocked;
        });

        const before = manager.dispatchGeneration(session);
        const scheduled = manager.runScheduledMessage(path, threadId, 'First scheduled prompt');
        let settled = false;
        void scheduled.then(
            () => {
                settled = true;
            },
            () => {
                settled = true;
            },
        );

        try {
            await Promise.race([
                entered,
                scheduled.then(() => assert.fail('Scheduled dispatch finished before reaching the native send')),
            ]);
            assert.equal(settled, false);
            assert.equal(manager.dispatchGeneration(session), before + 1);
            assert.equal(await manager.runScheduledMessage(path, threadId, 'Do not enqueue this'), 'busy');
            assert.equal(await manager.runScheduledMessage(undefined, threadId, 'Wrong workspace'), 'missing');
            assert.equal(nativeCalls, 1);
            assert.equal(settled, false);
        } finally {
            release();
            await scheduled;
        }

        assert.equal(await scheduled, 'started');
        assert.equal(workspace.path, path);
    },
);

test('registered automation workflow respects a suspended question and completes the next idle session', async (t) => {
    const { runtime, manager, workspace, path, session, threadId } = await fixture(t);
    const workflow = runtime.mastra.getWorkflow(AUTOMATION_WORKFLOW_ID);
    const fire = async (target, prompt) => {
        const run = await workflow.createRun();
        const result = await run.start({ inputData: { workspacePath: path, threadId: target, prompt } });

        assert.equal(result.status, 'success');

        return result.result.started;
    };
    const generation = manager.dispatchGeneration(session);
    assert.equal(await fire(threadId, 'Ask a question [mock:ask]'), true);
    await eventually(() => session.suspensions.hasPending());
    assert.equal(manager.dispatchGeneration(session), generation + 1);
    assert.equal(await fire(threadId, 'Do not bypass the question'), false);
    assert.equal(manager.dispatchGeneration(session), generation + 1);

    await manager.abortSession(workspace, threadId);
    await eventually(() => !session.suspensions.hasPending());

    const other = await manager.createSession({ workspacePath: path, modelId: 'mock/scripted' });
    assert.equal(await fire(other.id, 'Scheduled test response'), true);
    await eventually(async () => (await manager.runStatus(workspace, other.id)).current?.state === 'complete');
    const workflows = await runtime.mastra.getStorage().getStore('workflows');
    // The SDK cleans terminal snapshots asynchronously; wait for actual cleanup before closing storage.
    await eventually(
        async () => (await workflows.listWorkflowRuns({ workflowName: 'agentic-loop' })).runs.length === 0,
    );
});
