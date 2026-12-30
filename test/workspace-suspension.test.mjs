import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

// The SDK reads this value during module initialization, before any runtime starts.
process.env.MASTRA_SUSPENDED_RUN_TTL_MS = '25';
const { startRuntime } = await import('../dist/runtime/runtime.js');

test('a question protects its workspace even when the shared run index omits it', { timeout: 30000 }, async (t) => {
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
        const sandboxSettings = { profiles: [], assignments: [] };
        const settingsResponse = await request(`${runtime.url}/htp/settings`, {
            method: 'PUT',
            headers: { Authorization: 'Bearer workspace-suspension-fixture', 'Content-Type': 'application/json' },
            body: JSON.stringify({ dockerSandboxes: sandboxSettings }),
        });
        assert.equal(settingsResponse.status, 409);
        assert.equal(runtime.services.settings.get().dockerSandboxes, undefined);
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
    } finally {
        unsubscribe();
    }
});
