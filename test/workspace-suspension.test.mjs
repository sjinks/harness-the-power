import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startRuntime } from '../dist/runtime/runtime.js';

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

        // Isolate the lookup gap. Question, resume and workspace teardown still use the real runtime.
        t.mock.method(controller, 'listActiveThreadRuns', () => []);
        const rebuilt = await manager.refresh(workspace, { force: true });
        assert.equal(rebuilt, false, 'refresh must preserve the controller that owns the question');
        assert.equal(workspace.built.controller, controller);

        await session.respondToToolSuspension({ toolCallId, resumeData: 'Cyan' });
        assert.equal(await completed.promise, 'complete');
        assert.equal(await manager.refresh(workspace, { force: true }), true, 'a settled question permits rebuilding');
        assert.notEqual(workspace.built.controller, controller);
    } finally {
        unsubscribe();
    }
});
