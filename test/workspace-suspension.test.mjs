import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

// The SDK reads this value during module initialization, before any runtime starts.
process.env.MASTRA_SUSPENDED_RUN_TTL_MS = '25';
const { startRuntime } = await import('../dist/runtime/runtime.js');

async function fixture(t) {
    const directory = await mkdtemp(join(tmpdir(), 'htp-workspace-suspension-'));
    const path = join(directory, 'workspace');
    await mkdir(path);
    const env = { HOME: directory, COPILOT_HOME: directory, HTP_MOCK_MODEL: '1' };
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    let runtime;
    t.after(async () => {
        try {
            await runtime?.shutdown();
            await rm(directory, { recursive: true, force: true });
        } finally {
            for (const [key, value] of Object.entries(previous)) {
                if (value === undefined) {
                    delete process.env[key];
                } else {
                    process.env[key] = value;
                }
            }
        }
    });
    const request = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async () => globalThis.Response.json({ providers: {} }));
    runtime = await startRuntime({
        token: 'workspace-suspension-fixture',
        rendererOrigin: 'http://localhost',
        dataDir: join(directory, 'data'),
        appRoot: directory,
    });
    const manager = runtime.services.workspaces;
    const workspace = await manager.open(path, { trusted: true });
    const saveSandboxes = (dockerSandboxes) =>
        request(`${runtime.url}/htp/settings`, {
            method: 'PUT',
            headers: { Authorization: 'Bearer workspace-suspension-fixture', 'Content-Type': 'application/json' },
            body: JSON.stringify({ dockerSandboxes }),
        });

    return { runtime, manager, workspace, path, saveSandboxes };
}

test('a question protects its workspace even when the shared run index omits it', { timeout: 30000 }, async (t) => {
    const { runtime, manager, workspace, path, saveSandboxes } = await fixture(t);
    const profileId = 'acc23837-bbc5-4101-82be-cb1788811498';
    const profile = { id: profileId, name: 'Development', image: 'node:24-bookworm-slim', mounts: [], env: {} };
    const originalSandboxes = { profiles: [profile], assignments: [] };
    assert.equal((await saveSandboxes(originalSandboxes)).status, 200);
    const assignedSandboxes = { profiles: [profile], assignments: [{ workspacePath: workspace.path, profileId }] };
    const created = await manager.createSession({ workspacePath: path, modelId: 'mock/scripted' });
    const controller = workspace.built.controller;
    const session = await controller.getSession(created.id);
    assert.ok(session);
    const temporary = await manager.createSession({ workspacePath: path, modelId: 'mock/scripted' });
    const temporarySession = await controller.getSession(temporary.id);
    assert.ok(workspace.liveSessions.has(temporarySession));
    await controller.deleteSession({ sessionId: temporary.id });
    assert.ok(!workspace.liveSessions.has(temporarySession));

    const asked = Promise.withResolvers();
    const completed = Promise.withResolvers();
    const unsubscribe = session.subscribe((event) => {
        if (event.type === 'tool_suspended' && event.toolName === 'ask_user') {
            asked.resolve(event.toolCallId);
        }

        if (event.type === 'agent_end' && event.reason !== 'suspended') {
            completed.resolve(event.reason);
        }
    });

    try {
        await session.sendMessage({ content: 'Ask me [mock:ask]' });
        const toolCallId = await asked.promise;
        assert.ok(session.suspensions.hasPending());
        // SDK eviction is lazy. A fresh run in Quick Chat sweeps expired entries in the shared index.
        await delay(30);
        const quick = manager.quick();
        const sweep = await manager.createSession({ modelId: 'mock/scripted' });
        await (await quick.built.controller.getSession(sweep.id)).sendMessage({ content: 'Sweep expired runs' });
        assert.ok(!controller.listActiveThreadRuns().some((run) => run.threadId === created.id));

        const rebuilt = await manager.refresh(workspace, { force: true });
        assert.equal(rebuilt, false, 'refresh must preserve the controller that owns the question');
        assert.equal(workspace.built.controller, controller);
        await assert.rejects(manager.setTrusted(path, false), { status: 409 });
        assert.equal(workspace.trusted, true);
        assert.equal((await saveSandboxes(assignedSandboxes)).status, 409);
        assert.equal((await saveSandboxes({ profiles: [], assignments: [] })).status, 409);
        assert.deepEqual(runtime.services.settings.get().dockerSandboxes, originalSandboxes);
        await assert.rejects(manager.createSession({ workspacePath: path, modelId: 'mock/scripted' }), {
            status: 409,
            message: /pending questions/u,
        });

        // Hold the SDK at the transport boundary after it has consumed the suspension but before it registers a run.
        const agent = session.machinery.getAgent();
        const sendResume = agent.sendStreamResume;
        const enteringResume = Promise.withResolvers();
        const releaseResume = Promise.withResolvers();
        t.mock.method(agent, 'sendStreamResume', async function (...args) {
            enteringResume.resolve();
            await releaseResume.promise;

            return sendResume.apply(this, args);
        });
        const answering = session.respondToToolSuspension({ toolCallId, resumeData: 'Cyan' });

        try {
            await enteringResume.promise;
            assert.equal(session.suspensions.hasPending(), false);
            assert.ok(!controller.listActiveThreadRuns().some((run) => run.threadId === created.id));
            assert.equal(
                await manager.refresh(workspace, { force: true }),
                false,
                'refresh must preserve the armed resume',
            );
        } finally {
            releaseResume.resolve();
            await answering;
        }

        assert.equal(await completed.promise, 'complete');
        assert.equal(await manager.refresh(workspace, { force: true }), true, 'a settled question permits rebuilding');
        assert.notEqual(workspace.built.controller, controller);
        assert.equal(workspace.liveSessions.size, 0);
        assert.equal((await manager.setTrusted(path, false)).trusted, false);
        assert.equal((await saveSandboxes(assignedSandboxes)).status, 200);
        assert.deepEqual(runtime.services.settings.get().dockerSandboxes, assignedSandboxes);
    } finally {
        unsubscribe();
    }
});

test(
    'an armed permission prompt protects its workspace independently of run tracking',
    { timeout: 30000 },
    async (t) => {
        const { manager, workspace, path } = await fixture(t);
        const created = await manager.createSession({
            workspacePath: path,
            modelId: 'mock/scripted',
            permissions: 'manual',
        });
        const controller = workspace.built.controller;
        const session = await controller.getSession(created.id);
        assert.ok(session);
        const approval = Promise.withResolvers();
        const unsubscribe = session.subscribe((event) => {
            if (event.type === 'tool_approval_required') approval.resolve();
        });
        const running = session.sendMessage({ content: 'Wait for approval [mock:command]' });

        try {
            await Promise.race([approval.promise, running]);
            assert.equal(session.approval.isArmed(), true);
            assert.equal(session.suspensions.hasPending(), false);
            // Suppress the competing run signals only while checking the independent approval guard.
            const run = t.mock.method(session.run, 'isRunning', () => false);
            const index = t.mock.method(controller, 'listActiveThreadRuns', () => []);

            try {
                assert.equal(await manager.refresh(workspace, { force: true }), false);
                assert.equal(workspace.built.controller, controller);
            } finally {
                run.mock.restore();
                index.mock.restore();
            }
        } finally {
            unsubscribe();
            await session.abort();
            await running;
        }

        assert.equal(await manager.refresh(workspace, { force: true }), true);
    },
);
