import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkspaceManager } from '../dist/runtime/workspaces.js';

for (const failure of ['begin validation', 'stop validation', 'stop write']) {
    test(`cancellation aborts native execution despite journal ${failure} failure`, async (t) => {
        const dir = await mkdtemp(join(tmpdir(), 'htp-abort-journal-'));
        const manager = new WorkspaceManager({
            dataDir: dir,
            settings: { get: () => ({}), onChange() {} },
            mcp: { onToolsChanged: () => () => undefined },
            log: { warn() {} },
        });
        t.after(async () => {
            session.thread.getSettingOn = async () => undefined;
            await manager.shutdown();
            await rm(dir, { recursive: true, force: true });
        });
        const execution = new AbortController();
        const snapshot = {
            version: 1,
            current: { id: 'run', runtimeId: 'runtime', startedAt: '2026-01-01T00:00:00Z', state: 'running' },
            stops: [],
        };
        // Fake the native session/persistence and unrelated service boundaries; exercise the real manager and journal.
        const session = {
            identity: { getResourceId: () => 'workspace' },
            run: { isRunning: () => failure !== 'begin validation' },
            suspensions: { hasPending: () => failure === 'begin validation' },
            approval: { isArmed: () => false },
            thread: {
                getId: () => 'thread',
                getSettingOn: async () =>
                    failure === 'stop write' ? structuredClone(snapshot) : { version: 'invalid' },
                setSettingOn: async () => {
                    throw new Error('Fixture persistence write failed');
                },
            },
            abort: () => execution.abort(),
        };
        t.mock.method(WorkspaceManager, 'resume', async () => session);
        const expected = failure === 'stop write' ? /Fixture persistence write failed/ : /Stored run status is invalid/;
        await assert.rejects(manager.abortSession({}, 'thread'), expected);
        assert.equal(execution.signal.aborted, true, 'journal failures must not leave native execution active');
    });
}
