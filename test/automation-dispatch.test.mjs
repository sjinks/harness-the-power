import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startRuntime } from '../dist/runtime/runtime.js';
import { SessionStartupCancelledError } from '@mastra/core/agent-controller';
import { WorkspaceManager } from '../dist/runtime/workspaces.js';
import { RUN_STATUS_KEY } from '../dist/shared/run-status.js';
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
    const start = () =>
        startRuntime({
            token: 'automation-fixture',
            rendererOrigin: 'http://localhost',
            dataDir: directory,
            appRoot: directory,
            testProviderCatalogEnabled: true,
        });

    runtime = await start();
    const manager = runtime.services.workspaces;
    const workspace = await manager.open(path, { trusted: true });
    const created = await manager.createSession({ workspacePath: path, modelId: 'mock/scripted' });
    const session = await workspace.built.controller.getSession(created.id);
    assert.ok(session);

    const restart = async () => {
        await runtime.shutdown();
        runtime = await start();
        const next = runtime.services.workspaces;
        const opened = await next.open(path, { trusted: true });

        return {
            runtime,
            manager: next,
            workspace: opened,
            session: await WorkspaceManager.resume(opened, created.id),
        };
    };

    return { runtime, manager, workspace, path, session, threadId: created.id, restart };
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

test('a restored suspended journal prevents a new turn after runtime restart', { timeout: 20_000 }, async (t) => {
    const f = await fixture(t);
    assert.equal(await f.manager.runScheduledMessage(f.path, f.threadId, 'Ask a question [mock:ask]'), 'started');
    await eventually(async () => (await f.manager.runStatus(f.workspace, f.threadId)).current?.state === 'suspended');
    const before = await f.manager.runStatus(f.workspace, f.threadId);
    const restarted = await f.restart();
    assert.ok(restarted.session);
    // Graceful fixture shutdown cancels the SDK suspension. Restore its actual suspended journal
    // to model an abrupt exit that persisted the question but lost the in-memory suspension.
    await restarted.session.thread.setSetting({ key: RUN_STATUS_KEY, value: before });
    assert.deepEqual(await restarted.manager.runStatus(restarted.workspace, f.threadId), before);
    t.mock.method(restarted.session.suspensions, 'hasPending', () => false);
    const native = t.mock.method(restarted.session, 'sendMessage', async () =>
        assert.fail('Unanswered question superseded'),
    );

    assert.equal(await restarted.manager.runScheduledMessage(f.path, f.threadId, 'Must not send'), 'busy');
    assert.equal(native.mock.callCount(), 0);
    assert.deepEqual(await restarted.manager.runStatus(restarted.workspace, f.threadId), before);
});

test(
    'scheduled admission skips a pending routing reservation and cancellation is not a workflow failure',
    { timeout: 15_000 },
    async (t) => {
        const { manager, path, threadId } = await fixture(t);
        const reached = Promise.withResolvers();
        const release = Promise.withResolvers();
        const original = manager.refresh.bind(manager);
        t.mock.method(manager, 'refresh', async (...args) => {
            reached.resolve();
            await release.promise;

            return original(...args);
        });
        const first = manager.runScheduledMessage(path, threadId, 'Cancelled admission');

        try {
            await reached.promise;
            assert.equal(await manager.runScheduledMessage(path, threadId, 'Must not queue'), 'busy');
            manager.abortRouting(threadId);
        } finally {
            release.resolve();
        }

        assert.equal(await first, 'busy');
        assert.equal(manager.isRouting(threadId), false);
    },
);

test('scheduled native rejection propagates, startup cancellation skips, and subsequent admission works', async (t) => {
    const { manager, path, session, threadId } = await fixture(t);
    let call = 0;
    t.mock.method(session, 'sendMessage', async () => {
        call += 1;

        if (call === 1) {
            throw new Error('fixture native rejection');
        }

        if (call === 2) {
            throw new SessionStartupCancelledError();
        }
    });

    assert.equal(await manager.runScheduledMessage(path, 'missing-thread', 'Missing'), 'missing');
    assert.equal(await manager.runScheduledMessage(undefined, threadId, 'Foreign'), 'missing');
    await assert.rejects(manager.runScheduledMessage(path, threadId, 'Native failure'), /fixture native rejection/);
    assert.equal(await manager.runScheduledMessage(path, threadId, 'Cancelled startup'), 'busy');
    assert.equal(await manager.runScheduledMessage(path, threadId, 'Next occurrence'), 'started');
    assert.equal(call, 3);
});

test('a deferred controller rebuild makes the scheduled session skip instead of failing', async (t) => {
    const { manager, path, workspace, session, threadId } = await fixture(t);
    const generation = manager.dispatchGeneration(session);
    t.mock.method(manager, 'refresh', async () => {
        workspace.stale = true;

        return false;
    });
    assert.equal(await manager.runScheduledMessage(path, threadId, 'Stale controller'), 'busy');
    assert.equal(manager.dispatchGeneration(session), generation);
    workspace.stale = false;
});

test(
    'steering a scheduled startup does not report the cancelled workflow as started',
    { timeout: 15_000 },
    async (t) => {
        const { runtime, manager, path, session, threadId } = await fixture(t);
        const entered = Promise.withResolvers();
        const cancelled = Promise.withResolvers();
        t.mock.method(session, 'sendMessage', async () => {
            entered.resolve();
            await cancelled.promise;

            throw new SessionStartupCancelledError();
        });
        const steer = t.mock.method(session, 'steer', async () => {
            cancelled.resolve();
        });

        const workflow = runtime.mastra.getWorkflow(AUTOMATION_WORKFLOW_ID);
        const run = await workflow.createRun();
        const execution = run.start({ inputData: { workspacePath: path, threadId, prompt: 'Scheduled startup' } });

        try {
            await entered.promise;
            await manager.sendMessage(path, threadId, 'Steer the startup', undefined, { steer: true });
            assert.equal(steer.mock.callCount(), 1);
        } finally {
            cancelled.resolve();
        }

        const outcome = await execution;
        assert.equal(outcome.status, 'success');
        assert.equal(outcome.result.started, false);
    },
);
