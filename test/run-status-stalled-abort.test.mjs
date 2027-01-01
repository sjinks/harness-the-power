import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkspaceManager } from '../dist/runtime/workspaces.js';
import { strictSettingsFixture } from './helpers/run-status-persistence.mjs';

for (const action of ['stop', 'pre-dispatch stop', 'pause', 'clear']) {
    for (const boundary of ['read', 'write']) {
        for (const outcome of ['success', 'failure']) {
            test(
                `${action} aborts before a stalled journal ${boundary} settles with ${outcome}`,
                { timeout: 10_000 },
                async (t) => {
                    const directory = await mkdtemp(join(tmpdir(), 'htp-stalled-abort-'));
                    const gate = Promise.withResolvers();
                    const entered = Promise.withResolvers();
                    const execution = new AbortController();
                    const persistenceError = new Error('Delayed journal persistence failed');
                    let settled = false;
                    let goal = { objective: 'Fixture goal', status: 'active', runsUsed: 0, maxRuns: 3 };
                    let metadata = {
                        htpRunStatus: {
                            version: 1,
                            current: {
                                id: 'running-fixture',
                                runtimeId: 'runtime-fixture',
                                startedAt: '2026-01-01T00:00:00Z',
                                state: 'running',
                            },
                            stops: [],
                        },
                    };

                    async function stalled() {
                        entered.resolve();
                        await gate.promise;

                        if (outcome === 'failure') {
                            throw persistenceError;
                        }
                    }

                    // Replace native execution/storage and unrelated services; run the real manager and journal.
                    const session = {
                        identity: { getResourceId: () => 'workspace' },
                        run: {
                            isRunning: () => action !== 'pre-dispatch stop' && !execution.signal.aborted,
                            getRunId: () => undefined,
                        },
                        mode: { get: () => 'build' },
                        suspensions: { hasPending: () => action === 'pre-dispatch stop' },
                        approval: { isArmed: () => false },
                        thread: { getId: () => 'thread' },
                        getMemory: async () => ({
                            getThreadById: async () => {
                                if (boundary === 'read') {
                                    await stalled();
                                }

                                return { resourceId: 'workspace', metadata: structuredClone(metadata) };
                            },
                            updateThread: async ({ metadata: next }) => {
                                if (boundary === 'write') {
                                    await stalled();
                                }

                                metadata = structuredClone(next);
                            },
                        }),
                        abort: () => execution.abort(),
                        abortSettled: async () => undefined,
                    };

                    strictSettingsFixture(session);
                    const manager = new WorkspaceManager({
                        dataDir: directory,
                        settings: { get: () => ({ goalMaxRuns: 3 }), onChange() {} },
                        mcp: { onToolsChanged: () => () => undefined },
                        log: { warn() {} },
                    });

                    t.after(async () => {
                        gate.resolve();
                        await manager.shutdown();
                        await rm(directory, { recursive: true, force: true });
                    });
                    t.mock.method(WorkspaceManager, 'resume', async () => session);
                    const workspace = {
                        resourceId: 'workspace',
                        built: {
                            controller: { queryThreadById: async () => ({ resourceId: 'workspace' }) },
                            agent: {
                                getObjective: async () => goal,
                                updateObjectiveOptions: async ({ status }) => {
                                    goal = { ...goal, status };

                                    return goal;
                                },
                                clearObjective: async () => {
                                    goal = undefined;
                                },
                            },
                            progress: { reset: async () => undefined, read: async () => null },
                        },
                    };
                    const request =
                        action === 'pause' || action === 'clear'
                            ? manager.conversationGoal(workspace, 'thread', { action })
                            : manager.abortSession(workspace, 'thread');
                    // Attach both handlers immediately so delayed failures remain observable, not unhandled rejections.
                    const result = request.then(
                        (value) => {
                            settled = true;

                            return { value };
                        },
                        (error) => {
                            settled = true;

                            return { error };
                        },
                    );

                    try {
                        await entered.promise;
                        assert.equal(
                            execution.signal.aborted,
                            true,
                            'native execution must stop while persistence is still blocked',
                        );
                        assert.equal(settled, false, 'the request must still await/report persistence');
                    } finally {
                        gate.resolve();
                    }

                    const completed = await result;

                    if (outcome === 'failure') {
                        assert.strictEqual(completed.error, persistenceError);
                    } else {
                        assert.equal(completed.error, undefined);
                        const stop = metadata.htpRunStatus.stops.at(-1);
                        assert.equal(stop.kind, action === 'pause' ? 'paused' : 'cancelled');
                        const reasons = {
                            pause: 'The user paused the conversation goal.',
                            clear: 'The user cleared the conversation goal.',
                            stop: 'The user cancelled the run.',
                            'pre-dispatch stop': 'The user cancelled the run.',
                        };

                        assert.equal(stop.reason, reasons[action]);
                        assert.equal(metadata.htpRunStatus.current.state, 'stopped');
                    }
                },
            );
        }
    }
}
