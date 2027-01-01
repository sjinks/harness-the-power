import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { WorkspaceManager } from '../dist/runtime/workspaces.js';
import { strictSettingsFixture } from './helpers/run-status-persistence.mjs';

for (const action of ['cancel', 'delete']) {
    test(`${action} waits for native abort settlement before completing`, async (t) => {
        const dir = await mkdtemp(join(tmpdir(), 'htp-abort-settlement-'));
        let flushed = false;
        const manager = new WorkspaceManager({
            mastra: {
                observability: {
                    flush: async () => {
                        flushed = true;
                    },
                },
            },
            dataDir: dir,
            settings: { get: () => ({}), onChange() {} },
            mcp: { onToolsChanged: () => () => undefined },
            log: { warn() {} },
        });
        const settlement = Promise.withResolvers();
        const started = Promise.withResolvers();
        let completed = false;
        let deleted = false;
        let settled = false;
        let endedBeforeSettlement = false;
        // Fake native abort settlement and storage; exercise the real manager's operation ordering.
        const session = {
            identity: { getResourceId: () => 'workspace' },
            run: { isRunning: () => true },
            suspensions: { hasPending: () => false },
            approval: { isArmed: () => false },
            thread: {
                getId: () => 'thread',
                delete: async () => {
                    assert.equal(flushed, true, 'pending traces must reach storage before thread deletion');
                    deleted = true;
                },
            },
            getMemory: async () => ({
                getThreadById: async () => ({ resourceId: 'workspace', metadata: {} }),
                updateThread: async () => undefined,
            }),
            abort: () => {
                started.resolve();

                return settlement.promise;
            },
            abortSettled: () => settlement.promise,
        };
        const workspace = {
            built: { controller: { getSession: async () => session, deleteSession: async () => undefined } },
            hooks: {
                sessionEnded: async () => {
                    endedBeforeSettlement = !settled;
                },
            },
        };

        strictSettingsFixture(session);
        t.mock.method(WorkspaceManager, 'resume', async () => session);
        t.mock.method(manager, 'quick', () => workspace);
        t.after(async () => {
            settlement.resolve();
            await manager.shutdown();
            await rm(dir, { recursive: true, force: true });
        });

        const operation = (
            action === 'cancel' ? manager.abortSession(workspace, 'thread') : manager.deleteSession(undefined, 'thread')
        ).then(() => {
            completed = true;
        });

        await started.promise;
        // Let all immediately runnable work finish while native settlement remains explicitly blocked.
        await setImmediate();
        assert.equal(completed, false, 'the operation must wait for abort settlement');
        assert.equal(deleted, false, 'thread storage must remain available during abort settlement');
        assert.equal(flushed, false, 'trace flush must wait for native abort settlement');

        settled = true;
        settlement.resolve();
        await operation;
        assert.equal(completed, true);
        assert.equal(deleted, action === 'delete');
        assert.equal(endedBeforeSettlement, false, 'session-ended hooks must follow native abort settlement');
    });
}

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
            mode: { get: () => 'build' },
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

test('journal rejection is handled while asynchronous session abort is pending', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'htp-abort-journal-'));
    const manager = new WorkspaceManager({
        dataDir: dir,
        settings: { get: () => ({}), onChange() {} },
        mcp: { onToolsChanged: () => () => undefined },
        log: { warn() {} },
    });
    const deferred = () => {
        let resolve;
        let reject;
        const promise = new Promise((res, rej) => {
            resolve = res;
            reject = rej;
        });

        return { promise, resolve, reject };
    };
    const abort = deferred();
    const persistenceStarted = deferred();
    const persistence = deferred();
    const unhandledRejections = [];
    const onUnhandledRejection = (error) => unhandledRejections.push(error);
    process.on('unhandledRejection', onUnhandledRejection);
    t.after(async () => {
        process.off('unhandledRejection', onUnhandledRejection);
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
    });

    const session = {
        identity: { getResourceId: () => 'workspace' },
        run: { isRunning: () => true },
        suspensions: { hasPending: () => false },
        approval: { isArmed: () => false },
        thread: { getId: () => 'thread' },
        getMemory: async () => ({
            getThreadById: async () => ({
                resourceId: 'workspace',
                metadata: {
                    htpRunStatus: {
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
            updateThread: () => {
                persistenceStarted.resolve();

                return persistence.promise;
            },
        }),
        abort: () => abort.promise,
    };

    strictSettingsFixture(session);
    t.mock.method(WorkspaceManager, 'resume', async () => session);

    const cancellation = manager.abortSession({}, 'thread');
    const rejection = assert.rejects(cancellation, /Fixture persistence write failed/);
    await persistenceStarted.promise;
    persistence.reject(new Error('Fixture persistence write failed'));
    await setImmediate();
    assert.deepEqual(unhandledRejections, [], 'a pending abort must not leave the persistence rejection unhandled');

    abort.resolve();
    await rejection;
});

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
