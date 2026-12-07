import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkspaceManager } from '../dist/runtime/workspaces.js';
import { strictSettingsFixture } from './helpers/run-status-persistence.mjs';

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
            session.getMemory = async () => ({
                getThreadById: async () => ({ resourceId: 'workspace', metadata: {} }),
                updateThread: async () => undefined,
            });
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
            thread: { getId: () => 'thread' },
            getMemory: async () => ({
                getThreadById: async () => ({
                    resourceId: 'workspace',
                    metadata: {
                        htpRunStatus: failure === 'stop write' ? structuredClone(snapshot) : { version: 'invalid' },
                    },
                }),
                updateThread: async () => {
                    throw new Error('Fixture persistence write failed');
                },
            }),
            abort: () => execution.abort(),
        };
        strictSettingsFixture(session);
        t.mock.method(WorkspaceManager, 'resume', async () => session);
        const expected = failure === 'stop write' ? /Fixture persistence write failed/ : /Stored run status is invalid/;
        await assert.rejects(manager.abortSession({}, 'thread'), expected);
        assert.equal(execution.signal.aborted, true, 'journal failures must not leave native execution active');
    });
}

for (const action of ['pause', 'clear']) {
    for (const failure of ['invalid metadata', 'write failure']) {
        test(`goal ${action} aborts native execution despite journal ${failure}`, async (t) => {
            const dir = await mkdtemp(join(tmpdir(), 'htp-goal-abort-journal-'));
            const manager = new WorkspaceManager({
                dataDir: dir,
                settings: { get: () => ({}), onChange() {} },
                mcp: { onToolsChanged: () => () => undefined },
                log: { warn() {} },
            });
            t.after(async () => {
                await manager.shutdown();
                await rm(dir, { recursive: true, force: true });
            });
            const execution = new AbortController();
            // Fake the native execution and persistence boundaries; the manager's pause/clear path is real.
            const session = {
                run: { isRunning: () => !execution.signal.aborted },
                identity: { getResourceId: () => 'workspace' },
                thread: { getId: () => 'thread' },
                getMemory: async () => ({
                    getThreadById: async () => ({
                        resourceId: 'workspace',
                        metadata: {
                            htpRunStatus:
                                failure === 'invalid metadata'
                                    ? { version: 'invalid' }
                                    : {
                                          version: 1,
                                          current: {
                                              id: 'run',
                                              runtimeId: 'runtime',
                                              startedAt: '2026-01-01T00:00:00Z',
                                              state: 'running',
                                          },
                                          stops: [],
                                      },
                        },
                    }),
                    updateThread: async () => {
                        throw new Error('Goal stop write failed');
                    },
                }),
                abort: () => execution.abort(),
            };
            const workspace = {
                resourceId: 'workspace',
                built: {
                    controller: { queryThreadById: async () => ({ resourceId: 'workspace' }) },
                    agent: { getObjective: async () => ({ status: 'active' }) },
                },
            };
            strictSettingsFixture(session);
            t.mock.method(WorkspaceManager, 'resume', async () => session);
            await assert.rejects(
                manager.conversationGoal(workspace, 'thread', { action }),
                failure === 'invalid metadata' ? /Stored run status is invalid/ : /Goal stop write failed/,
            );
            assert.equal(execution.signal.aborted, true, 'diagnostic persistence cannot block a goal abort');
        });
    }
}
