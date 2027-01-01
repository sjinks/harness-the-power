import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startRuntime } from '../dist/runtime/runtime.js';
import { RunStatusJournal } from '../dist/runtime/run-status.js';

test('shutdown runs session-end hooks, destroys hooks and disconnects MCP when journal flushing fails', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'htp-stop-shutdown-'));
    const env = { HOME: directory, COPILOT_HOME: directory, HTP_MOCK_MODEL: '1' };
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    let runtime;
    t.after(async () => {
        await runtime?.shutdown();
        await rm(directory, { recursive: true, force: true });

        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    });
    // External catalog discovery is irrelevant to local resource teardown.
    t.mock.method(globalThis, 'fetch', async () => globalThis.Response.json({ providers: {} }));
    runtime = await startRuntime({
        token: 'shutdown-fixture',
        rendererOrigin: 'http://localhost',
        dataDir: directory,
        appRoot: directory,
    });
    const manager = runtime.services.workspaces;
    const workspace = manager.quick();
    const effects = [];
    // Replace external lifecycle boundaries with observable effects, keeping real shutdown orchestration.
    t.mock.method(workspace.hookSessions, 'ids', () => ['thread']);
    t.mock.method(workspace.hooks, 'sessionEnded', async (id, reason) => effects.push(['session-end', id, reason]));
    t.mock.method(workspace.hooks, 'destroy', () => effects.push(['destroy']));
    t.mock.method(runtime.services.mcp, 'disconnect', async (path) => effects.push(['disconnect', path]));
    t.mock.method(runtime.log, 'warn', (message, details) => effects.push(['warning', details.error]));
    // A failed pending event write can belong to a session no longer tracked by interruptResource.
    const flush = t.mock.method(RunStatusJournal.prototype, 'flush', async () => {
        throw new Error('Pending stop write failed');
    });

    await manager.shutdown();
    assert.ok(effects.some(([type, error]) => type === 'warning' && /Pending stop write failed/.test(error)));
    assert.deepEqual(
        effects.filter(([type]) => type !== 'warning'),
        [['session-end', 'thread', 'user_exit'], ['destroy'], ['disconnect', undefined]],
    );
    flush.mock.restore();
});
