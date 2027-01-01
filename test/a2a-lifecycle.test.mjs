import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createClient } from '@libsql/client';
import { A2aService } from '../dist/runtime/integrations/a2a/service.js';
import { A2aLedger } from '../dist/runtime/integrations/a2a/ledger.js';
import { RunStatusJournal } from '../dist/runtime/run-status.js';
import { startRuntime } from '../dist/runtime/runtime.js';

const { Request, ReadableStream, TextEncoder } = globalThis;

test('final dispatch rejection settles the real workspace run journal without weakening the guard', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'htp-a2a-dispatch-status-'));
    const workspacePath = join(directory, 'workspace');
    await mkdir(workspacePath);
    const env = { HOME: directory, COPILOT_HOME: directory, HTP_MOCK_MODEL: '1' };
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    let runtime;
    t.after(async () => {
        try {
            await runtime?.shutdown();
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
    // Replace only remote catalog discovery and the native handoff; preparation and journal storage stay real.
    const originalFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (url, init) => {
        const hostname = new URL(typeof url === 'string' || url instanceof URL ? url : url.url).hostname;

        return hostname === '127.0.0.1' || hostname === 'localhost'
            ? originalFetch(url, init)
            : Promise.resolve(globalThis.Response.json({ providers: {} }));
    });
    runtime = await startRuntime({
        token: 'dispatch-status-fixture',
        rendererOrigin: 'http://localhost',
        dataDir: directory,
        appRoot: directory,
    });
    const manager = runtime.services.workspaces;
    const workspace = await manager.open(workspacePath, { trusted: true });

    for (const scenario of [
        'guard rejection',
        'cancellation after begin',
        'rejection during live run',
        'rejection after no-op begin',
        'queued rejection while suspended',
        'queued rejection while running',
    ]) {
        await t.test(scenario, async (t) => {
            const created = await manager.createSession({ workspacePath, modelId: 'mock/scripted' });
            const session = await workspace.built.controller.getSession(created.id);
            const journal = new RunStatusJournal(assert.fail);
            const queued = scenario.startsWith('queued');
            const live = scenario === 'rejection during live run' || scenario === 'queued rejection while running';
            const existing = live || queued || scenario === 'rejection after no-op begin';

            if (existing) {
                await journal.begin(session);

                if (scenario === 'queued rejection while suspended') {
                    journal.event(session, { type: 'agent_end', reason: 'suspended' });
                }

                if (live) {
                    t.mock.method(session.run, 'isRunning', () => true);
                }
            }

            const originalStatus = await journal.read(session);
            let began;
            let guardCalls = 0;
            let nativeCalls = 0;
            let microtaskPassed = false;
            t.mock.method(session, 'sendMessage', async () => {
                assert.equal(microtaskPassed, false, 'no await may separate the final guard and native handoff');
                nativeCalls++;
            });
            const begin = RunStatusJournal.prototype.begin;
            t.mock.method(RunStatusJournal.prototype, 'begin', async function (...args) {
                const reserved = await begin.apply(this, args);
                began = await journal.read(session);

                if (scenario === 'cancellation after begin') {
                    manager.abortRouting(created.id);
                }

                return reserved;
            });
            const rejection = new Error('Fixture authorization changed');
            await assert.rejects(
                manager.sendMessage(
                    workspacePath,
                    created.id,
                    'Rejected task',
                    {
                        beforeDispatch() {
                            guardCalls++;
                            assert.equal(
                                (queued ? originalStatus : began).current.state,
                                scenario === 'queued rejection while suspended' ? 'suspended' : 'running',
                                'the guard observes the existing lifecycle or the durable reservation',
                            );

                            throw rejection;
                        },
                    },
                    {
                        routeUserTurn: false,
                        queue: queued,
                        queuedMessageId: queued ? 'queued-fixture-message' : undefined,
                    },
                ),
                scenario === 'cancellation after begin' ? /dispatch was cancelled/u : (error) => error === rejection,
            );
            assert.equal(nativeCalls, 0);
            assert.equal(manager.dispatchGeneration(session), 0);
            assert.equal(guardCalls, scenario === 'cancellation after begin' ? 0 : 1);
            const status = await manager.runStatus(workspace, created.id);

            if (existing) {
                assert.deepEqual(
                    status,
                    originalStatus,
                    'a rejected turn must preserve a lifecycle it did not reserve',
                );
                assert.equal(began === undefined, queued, 'queued dispatch must skip begin entirely');

                return;
            }

            assert.equal(status.current.id, began.current.id);
            assert.equal(status.current.state, 'stopped');
            const cancelled = scenario === 'cancellation after begin';
            assert.equal(status.stops.at(-1).kind, cancelled ? 'cancelled' : 'failed');
            assert.equal(
                status.stops.at(-1).reason,
                cancelled
                    ? 'Message dispatch was cancelled before execution.'
                    : 'Message dispatch was rejected before execution.',
            );
            assert.equal(status.stops.at(-1).id, status.current.id);
            assert.deepEqual(
                await new RunStatusJournal(assert.fail).read(session),
                status,
                'a fresh journal sees the persisted stop',
            );

            // A later authorized turn gets a new lifecycle, retaining the rejected turn's diagnostic.
            t.mock.restoreAll();
            t.mock.method(session, 'sendMessage', async () => {
                assert.equal(microtaskPassed, false);
                nativeCalls++;
            });
            await manager.sendMessage(
                workspacePath,
                created.id,
                'Authorized task',
                {
                    beforeDispatch() {
                        globalThis.queueMicrotask(() => {
                            microtaskPassed = true;
                        });
                    },
                },
                { routeUserTurn: false },
            );
            const next = await manager.runStatus(workspace, created.id);
            assert.equal(nativeCalls, 1);
            assert.equal(manager.dispatchGeneration(session), 1);
            assert.equal(next.current.state, 'running');
            assert.notEqual(next.current.id, status.current.id);
            assert.deepEqual(next.stops, status.stops);
        });
    }
});

/** Minimal controlled HtP boundary for persistence failures and deliberately ordered late events. */
async function fixture(t) {
    const dir = await mkdtemp(join(tmpdir(), 'htp-a2a-lifecycle-'));
    const db = createClient({ url: pathToFileURL(join(dir, 'a2a.db')).href });
    const listeners = new Set();
    const logs = [];
    const workspace = { path: dir, name: 'Fixture', trusted: true, resourceId: 'resource' };
    const session = {
        thread: { getId: () => 'internal-session' },
        identity: { getResourceId: () => 'resource' },
        run: { isRunning: () => false, getRunId: () => undefined },
        approval: { isArmed: () => false },
        suspensions: { hasPending: () => false },
        subscribe: (listener) => {
            listeners.add(listener);

            return () => listeners.delete(listener);
        },
        emit: (event) => {
            for (const listener of listeners) {
                listener(event);
            }
        },
    };
    const workspaces = {
        find: () => workspace,
        dispatchGeneration: () => 1,
        createSession: async () => ({ id: 'internal-session', workspacePath: dir }),
        sendMessage: async (_path, _id, _content, beforeSend) => beforeSend.beforeDispatch(session, 1),
        runStatus: async () => ({ current: { id: 'run', state: 'complete' }, stops: [] }),
    };
    const f = { db, workspaces, session, logs };
    f.service = await A2aService.create({ workspaces, dataDir: dir, log: { error: (entry) => logs.push(entry) } });
    t.after(async () => {
        try {
            await f.service.close();
        } finally {
            db.close();
            await rm(dir, { recursive: true, force: true });
        }
    });
    await f.service.publish({ id: 'agent', workspacePath: dir, name: 'Fixture' });
    await f.service.configure({ enabled: true, requireAuthentication: false });
    f.rpc = async (method, params, id = 1) =>
        (
            await f.service.handle(
                new Request('http://127.0.0.1:4567/api/a2a/agent', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
                }),
            )
        ).json();
    f.accepted = (
        await f.rpc('message/send', {
            message: { messageId: 'message', role: 'user', parts: [{ kind: 'text', text: 'Original task' }] },
        })
    ).result;
    f.dir = dir;

    return f;
}

for (const pause of ['approval', 'suspension', 'durable suspension']) {
    for (const ending of ['agent_end', 'error']) {
        test(`${pause} after ${ending} remains observable through local resume and completion`, async (t) => {
            const f = await fixture(t);
            let paused = true;
            f.session.approval.isArmed = () => paused && pause === 'approval';
            f.session.suspensions.hasPending = () => paused && pause === 'suspension';

            f.workspaces.runStatus = async () => {
                let state = 'complete';

                if (paused) {
                    state = pause === 'durable suspension' ? 'suspended' : 'running';
                }

                return {
                    current: { id: 'run', state },
                    stops: [],
                };
            };

            f.session.emit(
                ending === 'agent_end'
                    ? { type: 'agent_end', reason: 'complete' }
                    : { type: 'error', retryable: false, error: 'Fixture error' },
            );
            const waiting = await f.rpc('tasks/get', { id: f.accepted.id });
            assert.equal(waiting.result.status.state, 'input-required');

            paused = false;
            f.session.emit({ type: 'agent_start' });
            const resumed = await f.rpc('tasks/get', { id: f.accepted.id });
            assert.equal(resumed.result.status.state, 'working');
            f.session.emit({ type: 'message_start', message: { id: 'resumed-answer', role: 'assistant' } });
            f.session.emit({
                type: 'message_update',
                id: 'resumed-answer',
                event: { type: 'text-delta', delta: 'Approved work completed' },
            });
            f.session.emit({ type: 'agent_end', reason: 'complete' });
            const completed = await f.rpc('tasks/get', { id: f.accepted.id });
            assert.equal(completed.result.status.state, 'completed');
            assert.equal(completed.result.artifacts[0].parts[0].text, 'Approved work completed');
        });
    }
}

test('a later local run cannot be attached to a task whose terminal status read is still pending', async (t) => {
    const f = await fixture(t);
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();

    f.workspaces.runStatus = async () => {
        started.resolve();
        await release.promise;

        return { current: { id: 'new-run', state: 'suspended' }, stops: [] };
    };

    f.session.emit({ type: 'agent_end', reason: 'complete' });
    await started.promise;
    f.session.emit({ type: 'agent_start' });
    f.session.emit({ type: 'message_start', message: { id: 'private-followup', role: 'assistant' } });
    f.session.emit({
        type: 'message_update',
        id: 'private-followup',
        event: { type: 'text-delta', delta: 'private next-turn output' },
    });
    release.resolve();
    const saved = (await f.rpc('tasks/get', { id: f.accepted.id })).result;
    assert.equal(saved.status.state, 'failed');
    assert.match(saved.status.message.parts[0].text, /new local run/u);
    assert.equal(saved.artifacts, undefined);
    assert.equal(JSON.stringify(saved).includes('private next-turn output'), false);
});

test('a stopped journal takes precedence over leftover approval display state', async (t) => {
    const f = await fixture(t);
    f.session.approval.isArmed = () => true;
    f.workspaces.runStatus = async () => ({
        current: { id: 'run', state: 'stopped' },
        stops: [{ id: 'run', kind: 'failed' }],
    });
    f.session.emit({ type: 'agent_end', reason: 'error' });
    const saved = (await f.rpc('tasks/get', { id: f.accepted.id })).result;
    assert.equal(saved.status.state, 'failed');
    assert.equal(saved.artifacts, undefined);
});

test('failed event persistence never acknowledges a stale task, and restart never redispatches it', async (t) => {
    const f = await fixture(t);
    await f.db.execute(
        "CREATE TRIGGER reject_terminal BEFORE UPDATE ON a2a_tasks BEGIN SELECT RAISE(ABORT, 'private database details'); END",
    );
    f.session.emit({ type: 'agent_end', reason: 'complete' });
    const response = await f.rpc('tasks/get', { id: f.accepted.id });
    assert.equal(response.error.code, -32603);
    assert.equal(f.service.status().status, 'error');
    assert.equal(JSON.stringify(f.logs).includes('private database details'), false);
    await assert.rejects(f.service.close());
    await f.db.execute('DROP TRIGGER reject_terminal');
    f.workspaces.createSession = async () => assert.fail('recovery must never create a session');
    f.service = await A2aService.create({ workspaces: f.workspaces, dataDir: f.dir });
    const recovered = (await f.rpc('tasks/get', { id: f.accepted.id })).result;
    assert.equal(recovered.status.state, 'failed');
    assert.match(recovered.status.message.parts[0].text, /interrupted.*not replayed/u);
});

test('the SQL ledger itself rejects a duplicate caller/publication/message reservation', async (t) => {
    const f = await fixture(t);
    const [row] = (await f.db.execute('SELECT * FROM a2a_tasks')).rows;
    await assert.rejects(
        f.db.execute({
            sql: 'INSERT INTO a2a_tasks (id, caller_id, agent_id, message_id, state, value) VALUES (?, ?, ?, ?, ?, ?)',
            args: ['another-task', row.caller_id, row.agent_id, row.message_id, row.state, row.value],
        }),
        /UNIQUE constraint failed/u,
    );
    assert.equal((await f.db.execute('SELECT COUNT(*) AS total FROM a2a_tasks')).rows[0].total, 1);
});

test('an inaccessible publication error echoes the JSON-RPC request ID', async (t) => {
    const f = await fixture(t);
    await f.service.unpublish('agent');
    const response = await f.rpc('tasks/get', { id: f.accepted.id }, 'request-42');
    assert.equal(response.id, 'request-42');
    assert.equal(response.error.code, -32001);
});

for (const variant of ['omitted retryability', 'nested terminal retryability', 'cyclic error cause']) {
    test(`${variant} quarantines output while terminal status is pending`, async (t) => {
        const f = await fixture(t);
        const started = Promise.withResolvers();
        const release = Promise.withResolvers();

        f.workspaces.runStatus = async () => {
            started.resolve();
            await release.promise;

            return { current: { id: 'private-run', state: 'suspended' }, stops: [] };
        };

        let error = new Error('Fixture terminal error');

        if (variant === 'nested terminal retryability') {
            error = new Error('Outer error', {
                cause: Object.assign(new Error('Inner error'), { isRetryable: false }),
            });
            f.session.run.isRunning = () => true;
        } else if (variant === 'cyclic error cause') {
            error.cause = error;
        }

        f.session.emit({ type: 'error', error });
        await started.promise;
        f.session.emit({ type: 'agent_start' });
        f.session.emit({ type: 'message_start', message: { id: 'private', role: 'assistant' } });
        f.session.emit({
            type: 'message_update',
            id: 'private',
            event: { type: 'text-delta', delta: 'private local text' },
        });
        release.resolve();
        const saved = (await f.rpc('tasks/get', { id: f.accepted.id })).result;
        assert.equal(saved.status.state, 'failed');
        assert.match(saved.status.message.parts[0].text, /new local run/u);
        assert.equal(saved.artifacts, undefined);
        const row = (await f.db.execute('SELECT value FROM a2a_tasks')).rows[0];
        assert.equal(JSON.parse(row.value).output, '');
        assert.equal(f.service.status().status, 'ready');
    });
}

test('retryable errors on a live run allow original-task output after reconciliation', async (t) => {
    const f = await fixture(t);
    f.session.run.isRunning = () => true;
    f.workspaces.runStatus = async () => ({ current: { id: 'run', state: 'running' }, stops: [] });
    f.session.emit({ type: 'error', retryable: true, error: new Error('Transient fixture error') });
    assert.equal((await f.rpc('tasks/get', { id: f.accepted.id })).result.status.state, 'working');
    f.session.emit({ type: 'message_start', message: { id: 'answer', role: 'assistant' } });
    f.session.emit({ type: 'message_update', id: 'answer', event: { type: 'text-delta', delta: 'Original result' } });
    f.workspaces.runStatus = async () => ({ current: { id: 'run', state: 'complete' }, stops: [] });
    f.session.emit({ type: 'agent_end', reason: 'complete' });
    const saved = (await f.rpc('tasks/get', { id: f.accepted.id })).result;
    assert.equal(saved.status.state, 'completed');
    assert.equal(saved.artifacts[0].parts[0].text, 'Original result');
});

const continuationEvents = [
    { name: 'retryable error', event: { type: 'error', retryable: true, error: 'Transient fixture error' } },
    { name: 'live ambiguous error', event: { type: 'error', error: 'Unclassified fixture error' } },
    { name: 'suspended ending', event: { type: 'agent_end', reason: 'suspended' } },
];

for (const { name, event } of continuationEvents) {
    for (const reconciledState of ['continuing', 'complete']) {
        test(`${name} preserves same-run completion during a status read reporting ${reconciledState}`, async (t) => {
            const f = await fixture(t);
            const started = Promise.withResolvers();
            const release = Promise.withResolvers();
            f.session.run.isRunning = () => true;
            f.session.run.getRunId = () => 'original-native-run';
            f.session.emit({ type: 'agent_start' });
            let firstRead = true;

            f.workspaces.runStatus = async () => {
                if (firstRead) {
                    firstRead = false;
                    started.resolve();
                    await release.promise;
                    let state = 'complete';

                    if (reconciledState === 'continuing') {
                        state = event.type === 'agent_end' ? 'suspended' : 'running';
                    }

                    return { current: { id: 'run', state }, stops: [] };
                }

                return { current: { id: 'run', state: 'complete' }, stops: [] };
            };

            f.session.emit({ type: 'message_start', message: { id: 'earlier-answer', role: 'assistant' } });
            f.session.emit({
                type: 'message_update',
                id: 'earlier-answer',
                event: { type: 'text-delta', delta: 'Superseded partial answer' },
            });
            f.session.emit(event);
            await started.promise;

            try {
                // Mastra emits agent_start again when resuming the same suspended run.
                if (event.type === 'agent_end') {
                    f.session.emit({ type: 'agent_start' });
                }

                f.session.emit({ type: 'message_start', message: { id: 'final-answer', role: 'assistant' } });
                f.session.emit({
                    type: 'message_update',
                    id: 'final-answer',
                    event: { type: 'text-delta', delta: 'Original task ' },
                });
                f.session.emit({
                    type: 'message_update',
                    id: 'final-answer',
                    event: { type: 'text-delta', delta: 'finished during reconciliation' },
                });
                f.session.emit({ type: 'agent_end', reason: 'complete' });
            } finally {
                release.resolve();
            }

            const saved = (await f.rpc('tasks/get', { id: f.accepted.id })).result;
            assert.equal(saved.status.state, 'completed');
            assert.equal(saved.artifacts[0].parts[0].text, 'Original task finished during reconciliation');
            const row = (await f.db.execute('SELECT value FROM a2a_tasks')).rows[0];
            assert.equal(JSON.parse(row.value).output, 'Original task finished during reconciliation');
        });
    }

    for (const identity of ['same', 'different', 'missing', 'null']) {
        test(`${name} accepts only the same known run after reconciliation settles (${identity})`, async (t) => {
            const f = await fixture(t);
            let nativeRunId = 'original-native-run';
            f.session.run.getRunId = () => nativeRunId;
            f.session.run.isRunning = () => true;
            f.session.emit({ type: 'agent_start' });
            f.workspaces.runStatus = async () => ({
                current: { id: 'run', state: event.type === 'agent_end' ? 'suspended' : 'running' },
                stops: [],
            });
            f.session.emit(event);
            const paused = (await f.rpc('tasks/get', { id: f.accepted.id })).result;
            assert.equal(paused.status.state, event.type === 'agent_end' ? 'input-required' : 'working');

            if (identity === 'different') {
                nativeRunId = 'private-native-run';
            } else if (identity === 'missing') {
                nativeRunId = undefined;
            } else if (identity === 'null') {
                nativeRunId = null;
            }

            f.session.emit({ type: 'agent_start' });
            f.session.emit({ type: 'message_start', message: { id: 'resumed-answer', role: 'assistant' } });
            f.session.emit({
                type: 'message_update',
                id: 'resumed-answer',
                event: { type: 'text-delta', delta: 'Resumed output' },
            });
            f.workspaces.runStatus = async () => ({ current: { id: 'run', state: 'complete' }, stops: [] });
            f.session.emit({ type: 'agent_end', reason: 'complete' });

            const saved = (await f.rpc('tasks/get', { id: f.accepted.id })).result;
            const row = (await f.db.execute('SELECT value FROM a2a_tasks')).rows[0];
            const persisted = JSON.parse(row.value);

            if (identity === 'same') {
                assert.equal(saved.status.state, 'completed');
                assert.equal(saved.artifacts[0].parts[0].text, 'Resumed output');
                assert.equal(persisted.output, 'Resumed output');
            } else {
                assert.equal(saved.status.state, 'failed');
                assert.equal(saved.artifacts, undefined);
                assert.equal(persisted.output, '');
            }
        });
    }

    test(`${name} never adopts a new local run during reconciliation`, async (t) => {
        const f = await fixture(t);
        const started = Promise.withResolvers();
        const release = Promise.withResolvers();
        f.session.run.isRunning = () => true;
        f.session.run.getRunId = () => 'original-native-run';
        f.session.emit({ type: 'agent_start' });

        f.workspaces.runStatus = async () => {
            started.resolve();
            await release.promise;

            return { current: { id: 'private-run', state: 'complete' }, stops: [] };
        };

        f.session.emit(event);
        await started.promise;

        try {
            f.session.run.getRunId = () => 'private-native-run';
            f.session.emit({ type: 'agent_start' });
            f.session.emit({ type: 'message_start', message: { id: 'private-answer', role: 'assistant' } });
            f.session.emit({
                type: 'message_update',
                id: 'private-answer',
                event: { type: 'text-delta', delta: 'Private new-run output' },
            });
            f.session.emit({ type: 'agent_end', reason: 'complete' });
        } finally {
            release.resolve();
        }

        const saved = (await f.rpc('tasks/get', { id: f.accepted.id })).result;
        assert.equal(saved.status.state, 'failed');
        assert.match(saved.status.message.parts[0].text, /new local run/u);
        assert.equal(saved.artifacts, undefined);
        assert.equal(JSON.stringify(saved).includes('Private new-run output'), false);
        const row = (await f.db.execute('SELECT value FROM a2a_tasks')).rows[0];
        assert.equal(JSON.parse(row.value).output, '');
    });
}

test('terminal errors do not collect later same-generation output during reconciliation', async (t) => {
    const f = await fixture(t);
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    f.session.run.isRunning = () => true;

    f.workspaces.runStatus = async () => {
        started.resolve();
        await release.promise;

        return { current: { id: 'run', state: 'complete' }, stops: [] };
    };

    f.session.emit({ type: 'message_start', message: { id: 'answer', role: 'assistant' } });
    f.session.emit({ type: 'message_update', id: 'answer', event: { type: 'text-delta', delta: 'Confirmed answer' } });
    f.session.emit({ type: 'error', retryable: false, error: 'Terminal fixture error' });
    await started.promise;

    try {
        f.session.emit({ type: 'message_start', message: { id: 'late-answer', role: 'assistant' } });
        f.session.emit({
            type: 'message_update',
            id: 'late-answer',
            event: { type: 'text-delta', delta: 'Unowned late output' },
        });
        f.session.emit({ type: 'agent_end', reason: 'complete' });
    } finally {
        release.resolve();
    }

    const saved = (await f.rpc('tasks/get', { id: f.accepted.id })).result;
    assert.equal(saved.status.state, 'completed');
    assert.equal(saved.artifacts[0].parts[0].text, 'Confirmed answer');
});

test('unavailable session status fails its task without disabling healthy storage or administration', async (t) => {
    const f = await fixture(t);

    f.workspaces.runStatus = async () => {
        throw new Error('Session deleted or unavailable');
    };

    f.session.emit({ type: 'agent_end', reason: 'complete' });
    const saved = (await f.rpc('tasks/get', { id: f.accepted.id })).result;
    assert.equal(saved.status.state, 'failed');
    assert.match(saved.status.message.parts[0].text, /session status is unavailable/u);
    assert.equal(saved.artifacts, undefined);
    assert.equal(f.service.status().status, 'ready');
    await f.service.unpublish('agent');
    assert.equal(f.service.status().publications.length, 0);
});

for (const completed of [true, false]) {
    test(`session deletion redacts ${completed ? 'completed' : 'active'} task output and preserves deduplication`, async (t) => {
        const f = await fixture(t);
        f.session.emit({ type: 'message_start', message: { id: 'answer', role: 'assistant' } });
        f.session.emit({
            type: 'message_update',
            id: 'answer',
            event: { type: 'text-delta', delta: 'Delete this result' },
        });

        if (completed) {
            f.session.emit({ type: 'agent_end', reason: 'complete' });
            assert.equal(
                (await f.rpc('tasks/get', { id: f.accepted.id })).result.artifacts[0].parts[0].text,
                'Delete this result',
            );
        }

        await f.service.sessionDeleted(f.dir, 'internal-session');
        // A late native completion cannot restore the deleted copy.
        f.session.emit({ type: 'agent_end', reason: 'complete' });
        f.workspaces.createSession = async () => assert.fail('a deleted message must not execute again');
        const replay = await f.rpc('message/send', {
            message: { messageId: 'message', role: 'user', parts: [{ kind: 'text', text: 'Original task' }] },
        });

        assert.equal(replay.result.id, f.accepted.id);
        assert.equal(replay.result.status.state, 'failed');
        assert.equal(replay.result.artifacts, undefined);
        assert.match(replay.result.status.message.parts[0].text, /deleted/u);
        const row = JSON.parse((await f.db.execute('SELECT value FROM a2a_tasks')).rows[0].value);
        assert.equal(row.output, '');
        assert.equal(row.sessionId, null);
        await f.service.close();
        f.service = await A2aService.create({ workspaces: f.workspaces, dataDir: f.dir });
        assert.equal((await f.rpc('tasks/get', { id: f.accepted.id })).result.artifacts, undefined);
    });
}

test('shutdown drains a delayed task after another task write fails, before closing storage', async (t) => {
    const f = await fixture(t);
    const secondSession = { ...f.session, thread: { getId: () => 'second-session' } };
    f.workspaces.createSession = async () => ({ id: 'second-session', workspacePath: f.dir });
    f.workspaces.sendMessage = async (_path, _id, _content, beforeSend) => beforeSend.beforeDispatch(secondSession, 1);
    const second = (
        await f.rpc('message/send', {
            message: { messageId: 'second', role: 'user', parts: [{ kind: 'text', text: 'Second task' }] },
        })
    ).result;
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();

    f.workspaces.runStatus = async (_workspace, sessionId) => {
        if (sessionId === 'second-session') {
            started.resolve();
            await release.promise;
        }

        return { current: { id: 'run', state: 'complete' }, stops: [] };
    };

    await f.db.execute(`CREATE TRIGGER reject_first BEFORE UPDATE ON a2a_tasks
        WHEN OLD.id = '${f.accepted.id}' BEGIN SELECT RAISE(ABORT, 'Fixture first write failure'); END`);
    f.session.emit({ type: 'agent_end', reason: 'complete' });
    await started.promise;
    assert.equal((await f.rpc('tasks/get', { id: f.accepted.id })).error.code, -32603);
    let settled = false;
    const closing = f.service.close();
    void closing.then(
        () => {
            settled = true;
        },
        () => {
            settled = true;
        },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    try {
        assert.equal(settled, false, 'close must wait for the delayed second task');
    } finally {
        release.resolve();
    }

    await assert.rejects(closing, (error) => error instanceof AggregateError && error.errors.length === 2);
    const row = (await f.db.execute({ sql: 'SELECT state FROM a2a_tasks WHERE id = ?', args: [second.id] })).rows[0];
    assert.equal(row.state, 'completed', 'second task persistence must finish before ledger close');
    await f.db.execute('DROP TRIGGER reject_first');
    f.service = await A2aService.create({ workspaces: f.workspaces, dataDir: f.dir });
});

function requestBody(method, params) {
    return JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
}

function sendParams(messageId = 'new-message', text = 'New task') {
    return { message: { messageId, role: 'user', parts: [{ kind: 'text', text }] } };
}

function slowRequest(service, token) {
    let controller;
    const body = new ReadableStream({
        start: (stream) => {
            controller = stream;
        },
    });
    const headers = { 'content-type': 'application/json' };

    if (token) {
        headers.authorization = `Bearer ${token}`;
    }

    const response = service.handle(
        new Request('http://127.0.0.1:4567/api/a2a/agent', {
            method: 'POST',
            headers,
            body,
            duplex: 'half',
        }),
    );

    return {
        response,
        finish: (value) => {
            controller.enqueue(new TextEncoder().encode(value));
            controller.close();
        },
    };
}

test('saturated slow protocol bodies cannot block local disablement and discovery capacity is HTTP 503', async (t) => {
    const f = await fixture(t);
    const requests = Array.from({ length: 64 }, () => slowRequest(f.service));
    let card;
    let disabledBeforeRelease;

    try {
        card = await f.service.handle(new Request('http://127.0.0.1:4567/api/.well-known/agent/agent-card.json'));
        disabledBeforeRelease = await Promise.race([
            f.service.configure({ enabled: false, requireAuthentication: false }).then(() => true),
            delay(2000, false, { ref: false }),
        ]);
    } finally {
        for (const request of requests) {
            request.finish(requestBody('tasks/get', { id: f.accepted.id }));
        }

        await Promise.all(requests.map((request) => request.response));
    }

    assert.equal(disabledBeforeRelease, true, 'local disablement must not wait for protocol bodies');
    assert.equal(card.status, 503);
    assert.deepEqual(await card.json(), { error: 'A2A service unavailable' });
    assert.equal(f.service.status().enabled, false);
});

test('caller revocation while a body is arriving is enforced before task reservation', async (t) => {
    const f = await fixture(t);
    const caller = await f.service.issueCaller({ name: 'Fixture caller', agentIds: ['agent'] });
    await f.service.configure({ enabled: true, requireAuthentication: true });
    const request = slowRequest(f.service, caller.token);
    let revokedBeforeRelease;

    try {
        revokedBeforeRelease = await Promise.race([
            f.service.revokeCaller(caller.id).then(() => true),
            delay(2000, false, { ref: false }),
        ]);
    } finally {
        request.finish(requestBody('message/send', sendParams()));
    }

    const response = await request.response;
    assert.equal(revokedBeforeRelease, true);
    assert.equal(response.status, 401);
    assert.equal((await f.db.execute('SELECT COUNT(*) AS total FROM a2a_tasks')).rows[0].total, 1);
});

test('revocation during session setup is independent and prevents native send admission', async (t) => {
    const f = await fixture(t);
    const caller = await f.service.issueCaller({ name: 'Fixture caller', agentIds: ['agent'] });
    await f.service.configure({ enabled: true, requireAuthentication: true });
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    let dispatched = false;

    f.workspaces.createSession = async () => {
        started.resolve();
        await release.promise;

        return { id: 'internal-session', workspacePath: f.dir };
    };

    f.workspaces.sendMessage = async () => {
        dispatched = true;
    };

    const sending = f.service.handle(
        new Request('http://127.0.0.1:4567/api/a2a/agent', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${caller.token}` },
            body: requestBody('message/send', sendParams()),
        }),
    );

    await started.promise;
    let revokedBeforeRelease;

    try {
        revokedBeforeRelease = await Promise.race([
            f.service.revokeCaller(caller.id).then(() => true),
            delay(2000, false, { ref: false }),
        ]);
    } finally {
        release.resolve();
    }

    await sending;
    assert.equal(revokedBeforeRelease, true);
    assert.equal(dispatched, false);
    const row = (await f.db.execute("SELECT state FROM a2a_tasks WHERE message_id = 'new-message'")).rows[0];
    assert.equal(row.state, 'failed');
});

test('discovery returns HTTP 503 rather than a successful RPC envelope when ledger writes fail', async (t) => {
    const f = await fixture(t);
    await f.db.execute(
        "CREATE TRIGGER reject_terminal BEFORE UPDATE ON a2a_tasks BEGIN SELECT RAISE(ABORT, 'Fixture storage failure'); END",
    );
    f.session.emit({ type: 'agent_end', reason: 'complete' });
    assert.equal((await f.rpc('tasks/get', { id: f.accepted.id })).error.code, -32603);
    const card = await f.service.handle(new Request('http://127.0.0.1:4567/api/.well-known/agent/agent-card.json'));
    assert.equal(card.status, 503);
    assert.deepEqual(await card.json(), { error: 'A2A service unavailable' });
    await assert.rejects(f.service.close());
    await f.db.execute('DROP TRIGGER reject_terminal');
    f.service = await A2aService.create({ workspaces: f.workspaces, dataDir: f.dir });
});

async function fillTerminalHistory(f) {
    const base = JSON.parse((await f.db.execute('SELECT value FROM a2a_tasks')).rows[0].value);
    // Real SQLite rows at the advertised boundary; no mock capacity predicate.
    await f.db.batch(
        Array.from({ length: 4095 }, (_, index) => {
            const task = { ...base, id: randomUUID(), messageId: `historical-${index}` };

            return {
                sql: 'INSERT INTO a2a_tasks (id, caller_id, agent_id, message_id, state, value) VALUES (?, ?, ?, ?, ?, ?)',
                args: [task.id, task.callerId, task.agentId, task.messageId, task.state, JSON.stringify(task)],
            };
        }),
        'write',
    );
}

test('full terminal-result retention reclaims capacity but archived message IDs never execute again, including after restart', async (t) => {
    const f = await fixture(t);
    f.session.emit({ type: 'message_start', message: { id: 'answer', role: 'assistant' } });
    f.session.emit({ type: 'message_update', id: 'answer', event: { type: 'text-delta', delta: 'Old saved output' } });
    f.session.emit({ type: 'agent_end', reason: 'complete' });
    await f.rpc('tasks/get', { id: f.accepted.id });
    await fillTerminalHistory(f);
    const accepted = await f.rpc('message/send', sendParams());
    assert.ok(accepted.result, 'terminal history must not permanently exhaust new-task capacity');
    assert.equal(accepted.result.status.state, 'working');
    assert.equal((await f.db.execute('SELECT COUNT(*) AS total FROM a2a_tasks')).rows[0].total, 4096);
    const tombstones = (await f.db.execute('SELECT * FROM a2a_tombstones')).rows;
    assert.equal(tombstones.length, 1);
    assert.equal(tombstones[0].id, f.accepted.id);
    assert.equal(JSON.stringify(tombstones).includes('Old saved output'), false);
    assert.equal((await f.rpc('tasks/get', { id: f.accepted.id })).error.code, -32001);
    f.workspaces.createSession = async () => assert.fail('archived keys must not create sessions');
    assert.equal((await f.rpc('message/send', sendParams('message', 'Original task'))).error.code, -32010);
    assert.equal((await f.rpc('message/send', sendParams('message', 'Changed text'))).error.code, -32009);
    await f.service.close();
    f.service = await A2aService.create({ workspaces: f.workspaces, dataDir: f.dir });
    assert.equal((await f.rpc('message/send', sendParams('message', 'Original task'))).error.code, -32010);
    assert.equal((await f.rpc('message/send', sendParams('message', 'Changed text'))).error.code, -32009);
});

test('a deletion tombstone prevents a late session association from dispatching or restoring output', async (t) => {
    const f = await fixture(t);

    f.workspaces.createSession = async () => {
        // Faithful ordering: session exists, but its A2A association is not persisted yet.
        await f.service.sessionDeleted(f.dir, 'deleted-during-creation');

        return { id: 'deleted-during-creation', workspacePath: f.dir };
    };

    f.workspaces.sendMessage = async () => assert.fail('a deleted session must not dispatch');
    const sending = await f.rpc('message/send', sendParams());
    assert.equal(sending.error.code, -32003);
    const replay = await f.rpc('message/send', sendParams());
    assert.equal(replay.result.status.state, 'failed');
    assert.match(replay.result.status.message.parts[0].text, /deleted/u);
    assert.equal(replay.result.artifacts, undefined);
    const row = JSON.parse(
        (await f.db.execute("SELECT value FROM a2a_tasks WHERE message_id = 'new-message'")).rows[0].value,
    );

    assert.equal(row.sessionId, null);
    assert.equal(row.output, '');
});

test('retention failure rolls back archival and preserves the original result and deduplication key', async (t) => {
    const f = await fixture(t);
    f.session.emit({ type: 'agent_end', reason: 'complete' });
    await f.rpc('tasks/get', { id: f.accepted.id });
    await fillTerminalHistory(f);
    await f.db.execute(
        "CREATE TRIGGER reject_eviction BEFORE DELETE ON a2a_tasks BEGIN SELECT RAISE(ABORT, 'Fixture eviction failure'); END",
    );
    f.workspaces.createSession = async () => assert.fail('failed reclamation must not start new execution');
    const failed = await f.rpc('message/send', sendParams());
    assert.equal(failed.error.code, -32603);
    assert.equal((await f.db.execute('SELECT COUNT(*) AS total FROM a2a_tombstones')).rows[0].total, 0);
    assert.equal((await f.db.execute('SELECT COUNT(*) AS total FROM a2a_tasks')).rows[0].total, 4096);
    const original = await f.rpc('message/send', sendParams('message', 'Original task'));
    assert.equal(original.result.id, f.accepted.id);
    assert.equal(original.result.status.state, 'completed');
    await f.db.execute('DROP TRIGGER reject_eviction');
});

for (const method of ['tasks/get', 'message/send']) {
    for (const redactionFails of [false, true]) {
        for (const phase of ['pending', 'settled']) {
            test(`already-admitted ${method} withholds fetched output across ${phase} ${redactionFails ? 'failing' : 'successful'} session deletion`, async (t) => {
                const f = await fixture(t);
                const output = 'Private completed output before deletion';
                f.session.emit({ type: 'message_start', message: { id: 'answer', role: 'assistant' } });
                f.session.emit({
                    type: 'message_update',
                    id: 'answer',
                    event: { type: 'text-delta', delta: output },
                });
                f.session.emit({ type: 'agent_end', reason: 'complete' });
                const params = method === 'tasks/get' ? { id: f.accepted.id } : sendParams('message', 'Original task');
                const completed = await f.rpc(method, params);
                assert.equal(completed.result.status.state, 'completed');
                assert.equal(completed.result.artifacts[0].parts[0].text, output);

                if (redactionFails) {
                    await f.db.execute(
                        "CREATE TRIGGER reject_redaction BEFORE UPDATE ON a2a_tasks BEGIN SELECT RAISE(ABORT, 'Fixture deletion failure'); END",
                    );
                }

                const fetched = Promise.withResolvers();
                const releaseFetch = Promise.withResolvers();
                const deleting = Promise.withResolvers();
                const releaseDeletion = Promise.withResolvers();
                const get = A2aLedger.prototype.get;
                const redactSession = A2aLedger.prototype.redactSession;
                // Gate the final read for both RPCs: duplicate sends read original(), then get().
                // Capture the real persisted value first so deletion cannot sanitize this snapshot.
                t.mock.method(A2aLedger.prototype, 'get', async function (id) {
                    const task = await get.call(this, id);

                    if (id === f.accepted.id) {
                        fetched.resolve(task);
                        await releaseFetch.promise;
                    }

                    return task;
                });
                t.mock.method(A2aLedger.prototype, 'redactSession', async function (...args) {
                    deleting.resolve();
                    await releaseDeletion.promise;

                    return redactSession.apply(this, args);
                });

                const reading = f.rpc(method, params);
                let deletion;

                try {
                    const snapshot = await fetched.promise;
                    assert.equal(snapshot.output, output);
                    deletion = f.service.sessionDeleted(f.dir, 'internal-session').then(
                        () => 'succeeded',
                        () => 'failed',
                    );
                    await deleting.promise;

                    if (phase === 'settled') {
                        releaseDeletion.resolve();
                        assert.equal(await deletion, redactionFails ? 'failed' : 'succeeded');
                    }

                    releaseFetch.resolve();
                    const response = await reading;
                    assert.equal(response.error.code, -32001);
                    assert.equal(response.result, undefined);
                    assert.equal(response.artifacts, undefined);
                    assert.equal(JSON.stringify(response).includes(output), false);
                } finally {
                    releaseFetch.resolve();
                    releaseDeletion.resolve();
                    await Promise.allSettled([reading, deletion]);

                    if (redactionFails) {
                        await f.db.execute('DROP TRIGGER reject_redaction');
                    }
                }

                assert.equal(await deletion, redactionFails ? 'failed' : 'succeeded');
            });
        }
    }
}

test('redaction persistence failure is not acknowledged and blocks access until repair', async (t) => {
    const f = await fixture(t);
    f.session.emit({ type: 'agent_end', reason: 'complete' });
    await f.rpc('tasks/get', { id: f.accepted.id });
    await f.db.execute(
        "CREATE TRIGGER reject_redaction BEFORE UPDATE ON a2a_tasks BEGIN SELECT RAISE(ABORT, 'Fixture deletion failure'); END",
    );
    await assert.rejects(f.service.sessionDeleted(f.dir, 'internal-session'));
    assert.equal(f.service.status().status, 'error');
    assert.equal((await f.rpc('tasks/get', { id: f.accepted.id })).error.code, -32603);
    assert.equal((await f.db.execute('SELECT COUNT(*) AS total FROM a2a_deleted_sessions')).rows[0].total, 1);
    await f.db.execute('DROP TRIGGER reject_redaction');
    await f.service.close();
    f.service = await A2aService.create({ workspaces: f.workspaces, dataDir: f.dir });
    assert.equal((await f.rpc('tasks/get', { id: f.accepted.id })).result.status.state, 'failed');
});

test('session deletion is scoped to both workspace and session identity', async (t) => {
    const f = await fixture(t);
    await f.service.sessionDeleted(`${f.dir}/different-workspace`, 'internal-session');
    await f.service.sessionDeleted(f.dir, 'different-session');
    assert.equal((await f.rpc('tasks/get', { id: f.accepted.id })).result.status.state, 'working');
    f.session.emit({ type: 'message_start', message: { id: 'answer', role: 'assistant' } });
    f.session.emit({
        type: 'message_update',
        id: 'answer',
        event: { type: 'text-delta', delta: 'Unrelated task result' },
    });
    f.session.emit({ type: 'agent_end', reason: 'complete' });
    const saved = (await f.rpc('tasks/get', { id: f.accepted.id })).result;
    assert.equal(saved.status.state, 'completed');
    assert.equal(saved.artifacts[0].parts[0].text, 'Unrelated task result');
});
