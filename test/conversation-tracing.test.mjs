import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startRuntime } from '../dist/runtime/runtime.js';
import { WorkspaceManager } from '../dist/runtime/workspaces.js';

test('conversation tracing saves model inputs locally only while enabled', async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'htp-tracing-'));
    let runtime;
    const env = { COPILOT_HOME: dataDir, HTP_MOCK_MODEL: '1' };
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    t.after(async () => {
        await runtime?.shutdown();
        await rm(dataDir, { recursive: true, force: true });
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    });
    const originalFetch = fetch;
    t.mock.method(globalThis, 'fetch', (url, init) => {
        if (new URL(typeof url === 'string' || url instanceof URL ? url : url.url).hostname === '127.0.0.1') {
            return originalFetch(url, init);
        }
        return Promise.resolve(globalThis.Response.json({ providers: {} }));
    });
    await mkdir(join(dataDir, 'agents'));
    await writeFile(
        join(dataDir, 'agents', 'trace-fixture.agent.md'),
        '---\nname: trace-fixture\ndescription: Trace fixture\n---\nTrace fixture custom instructions.',
    );
    const workspacePath = join(dataDir, 'workspace');
    await mkdir(join(workspacePath, 'src/feature'), { recursive: true });
    await mkdir(join(workspacePath, '.github/instructions'), { recursive: true });
    await writeFile(join(workspacePath, 'src/feature/feature.ts'), 'export const value = 42;');
    await writeFile(
        join(workspacePath, '.github/instructions/trace.instructions.md'),
        "---\napplyTo: '**/*.ts'\n---\nTrace fixture path reminder.",
    );
    runtime = await startRuntime({
        token: 'trace-fixture',
        rendererOrigin: 'http://localhost',
        dataDir,
        appRoot: dataDir,
    });
    const workspace = await runtime.services.workspaces.open(workspacePath);
    const storage = await runtime.mastra.getStorage().getStore('observability');
    const call = async (path, settings) => {
        const response = await fetch(`${runtime.url}/htp/${path}`, {
            method: settings === undefined ? 'GET' : 'PUT',
            headers: { Authorization: 'Bearer trace-fixture', 'Content-Type': 'application/json' },
            body: settings === undefined ? undefined : JSON.stringify(settings),
        });
        assert.equal(response.status, 200);
        return response.json();
    };
    const send = async (content) => {
        const created = await runtime.services.workspaces.createSession({
            modelId: 'mock/scripted',
            modeId: 'agent:trace-fixture',
            workspacePath: workspace.path,
        });
        const session = await WorkspaceManager.resume(workspace, created.id);
        try {
            await session.sendMessage({ content, untilIdle: true });
        } finally {
            await workspace.built.controller.deleteSession({ sessionId: created.id });
        }
        await runtime.mastra.observability.flush();
        return created.id;
    };
    assert.equal((await call('settings')).conversationTracing, false);
    const before = await send('Untraced before opt-in');
    assert.deepEqual((await storage.listTraces({ filters: { threadId: before } })).spans, []);

    assert.equal((await call('settings', { conversationTracing: true })).conversationTracing, true);
    const recorded = await send('Trace fixture user prompt [mock:inspect]');
    const traces = await storage.listTraces({ filters: { threadId: recorded } });
    const spans = (await Promise.all(traces.spans.map(({ traceId }) => storage.getTrace({ traceId })))).flatMap(
        (trace) => trace.spans,
    );
    const generation = spans.find((span) => span.spanType === 'model_generation');
    assert.ok(generation);
    assert.match(JSON.stringify(generation.input), /Trace fixture user prompt/);
    assert.match(JSON.stringify(generation.input), /Trace fixture custom instructions/);
    assert.ok(generation.endedAt);
    assert.ok(
        spans.some(
            (span) =>
                ['model_step', 'model_inference'].includes(span.spanType) &&
                JSON.stringify(span.input)?.includes('Trace fixture path reminder'),
        ),
        'the next model call records the path reminder added after the tool call',
    );

    assert.equal((await call('settings', { conversationTracing: false })).conversationTracing, false);
    const after = await send('Untraced after opt-out');
    assert.deepEqual((await storage.listTraces({ filters: { threadId: after } })).spans, []);
    assert.ok(await storage.getTrace({ traceId: generation.traceId }));
});
