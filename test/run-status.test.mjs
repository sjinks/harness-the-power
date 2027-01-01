import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strictSettingsFixture } from './helpers/run-status-persistence.mjs';
import { AgentController } from '@mastra/core/agent-controller';
import { Agent } from '@mastra/core/agent';
import { z } from 'zod';
import { Memory } from '@mastra/memory';
import { LibSQLStore } from '@mastra/libsql';
import { RunStatusJournal } from '../dist/runtime/run-status.js';
import { RUN_STATUS_KEY, currentRunStop } from '../dist/shared/run-status.js';

function fixture() {
    const values = new Map();
    const errors = [];
    let running = false;
    let pending = false;
    let writes = 0;
    let messages = [];
    // Fake only the native persistence/event boundary; use the real journal, classification and deduplication.
    const session = {
        identity: { getResourceId: () => 'workspace' },
        getMemory: async () => ({
            getThreadById: async () => ({ resourceId: 'workspace', metadata: Object.fromEntries(values) }),
            updateThread: async ({ metadata }) => {
                writes++;

                for (const [key, value] of Object.entries(metadata)) {
                    values.set(key, structuredClone(value));
                }
            },
        }),
        run: { isRunning: () => running },
        mode: { get: () => 'agent:planner' },
        approval: { isArmed: () => pending },
        suspensions: { hasPending: () => pending },
        thread: {
            getId: () => 'thread',
            listActiveMessages: async () => messages,
        },
    };

    strictSettingsFixture(session);
    const journal = new RunStatusJournal((error) => errors.push(error));

    return {
        session,
        journal,
        values,
        errors,
        writes: () => writes,
        running: (value) => {
            running = value;
        },
        pending: (value) => {
            pending = value;
        },
        messages: (value) => {
            messages = value;
        },
    };
}

test('begin reports ownership only for a newly persisted lifecycle', async () => {
    const f = fixture();
    assert.equal(await f.journal.begin(f.session), true);
    const reserved = await f.journal.read(f.session);
    assert.equal(reserved.current.modeId, 'agent:planner');
    const writes = f.writes();

    assert.equal(await f.journal.begin(f.session), false, 'an idle speculative reservation is already owned');
    assert.equal(await f.journal.begin(f.session, true), false, 'agent_start confirms the same reservation');
    assert.deepEqual(await f.journal.read(f.session), reserved);
    assert.equal(f.writes(), writes, 'no-op begins must not write metadata');

    f.journal.event(f.session, { type: 'agent_end', reason: 'suspended' });
    const suspended = await f.journal.read(f.session);
    f.running(true);
    assert.equal(await f.journal.begin(f.session), false, 'native execution owns the existing suspended lifecycle');
    assert.deepEqual(await f.journal.read(f.session), suspended);

    f.running(false);
    assert.equal(await f.journal.begin(f.session), true, 'a new idle dispatch owns its replacement reservation');
    const next = await f.journal.read(f.session);
    assert.notEqual(next.current.id, suspended.current.id);
    assert.equal(next.current.state, 'running');
    assert.deepEqual(next.stops, []);
});

for (const activity of ['run', 'approval', 'suspension']) {
    test(`legacy status recovery does not overwrite new ${activity} activity`, async () => {
        const f = fixture();
        let resume;
        let reportStarted;
        const gate = new Promise((resolve) => {
            resume = resolve;
        });
        const started = new Promise((resolve) => {
            reportStarted = resolve;
        });

        f.session.thread.listActiveMessages = async () => {
            reportStarted();
            await gate;

            return [
                {
                    id: 'old',
                    role: 'assistant',
                    createdAt: new Date(0),
                    content: { metadata: { errorMessage: 'old failure' }, parts: [] },
                },
            ];
        };

        const reading = f.journal.read(f.session);
        await started;

        if (activity === 'run') {
            f.running(true);
        } else if (activity === 'approval') {
            f.session.approval.isArmed = () => true;
        } else {
            f.session.suspensions.hasPending = () => true;
        }

        resume();
        const status = await reading;
        assert.equal(status.current, null);
        assert.deepEqual(status.stops, []);
    });
}

for (const reason of [
    'Execution paused: the 3-step budget was exhausted (3 steps since the latest user message).',
    'Execution paused: the 10-token budget was exhausted (24 reported input/output tokens since the latest user message).',
    'Execution stalled: 2 evidence steps repeated work without new evidence (configured stagnation limit: 2).',
]) {
    test(`persist and deduplicate guard stop: ${reason}`, async () => {
        const f = fixture();
        await f.journal.begin(f.session);
        f.running(true);
        f.journal.event(f.session, { type: 'agent_start' });
        f.journal.event(f.session, { type: 'error', error: new Error(reason), finishReason: 'tripwire' });
        const terminal = await f.journal.read(f.session);
        assert.equal(terminal.current.state, 'stopped', 'tripwires must finalize while native execution is active');
        assert.equal(terminal.stops[0].reason, reason);
        f.journal.event(f.session, { type: 'error', error: new Error('Cleanup failed') });
        f.running(false);
        f.journal.event(f.session, { type: 'agent_end', reason: 'error' });
        f.journal.event(f.session, { type: 'agent_end', reason: 'error' });
        const saved = await f.journal.read(f.session);
        assert.equal(saved.stops.length, 1);
        assert.equal(currentRunStop(saved).kind, 'paused');
        assert.equal(saved.stops[0].reason, reason);
        assert.equal(saved.stops[0].recoverable, true);
        const reopened = new RunStatusJournal(assert.fail);
        assert.deepEqual(await reopened.read(f.session), saved);
        const writes = f.writes();
        await reopened.read(f.session);
        assert.equal(f.writes(), writes, 'reading a stable stop must not update conversation ordering');
        assert.deepEqual(f.errors, []);
    });
}

test('transient provider/tool failures do not falsely mark a successfully completed run as stopped', async () => {
    const f = fixture();
    await f.journal.begin(f.session);
    f.running(true);
    f.journal.event(f.session, { type: 'error', error: new Error('retrying'), retryable: true });
    f.journal.event(f.session, { type: 'tool_end', isError: true });
    f.journal.event(f.session, { type: 'agent_end', reason: 'complete' });
    f.running(false);
    const saved = await f.journal.read(f.session);
    assert.equal(saved.current.state, 'complete');
    assert.deepEqual(saved.stops, []);
});

for (const lateEvent of [
    { type: 'error', error: new Error('Late cleanup failed') },
    { type: 'error', error: new Error('Late provider rejection'), retryable: false },
    { type: 'error', error: new Error('Late guard failure'), finishReason: 'tripwire' },
    { type: 'agent_end', reason: 'error' },
]) {
    test(`a completed run is unchanged by ${lateEvent.error?.message ?? 'a duplicate error end'}`, async () => {
        const f = fixture();
        await f.journal.begin(f.session);
        f.journal.event(f.session, { type: 'agent_end', reason: 'complete' });
        const completed = await f.journal.read(f.session);
        assert.equal(completed.current.state, 'complete');
        assert.deepEqual(completed.stops, []);

        f.journal.event(f.session, lateEvent);
        const saved = await f.journal.read(f.session);
        assert.deepEqual(saved, completed, 'late events must not change the terminal lifecycle or add a stop');
        assert.equal(currentRunStop(saved), undefined);
        assert.deepEqual(f.errors, []);
    });
}

test('a new lifecycle after completion can record its own terminal failure', async () => {
    const f = fixture();
    await f.journal.begin(f.session);
    f.journal.event(f.session, { type: 'agent_end', reason: 'complete' });
    const completed = await f.journal.read(f.session);

    f.running(true);
    f.journal.event(f.session, { type: 'agent_start' });
    f.journal.event(f.session, { type: 'error', error: new Error('New provider rejection'), retryable: false });
    const failed = await f.journal.read(f.session);
    assert.notEqual(failed.current.id, completed.current.id);
    assert.equal(failed.current.state, 'stopped');
    assert.equal(failed.stops.length, 1);
    assert.equal(failed.stops[0].id, failed.current.id);
    assert.equal(failed.stops[0].reason, 'New provider rejection');
    assert.equal(failed.stops[0].recoverable, false);
    assert.deepEqual(f.errors, []);
});

test('explicit cancellation persists without needing a final assistant message and late events do not duplicate it', async () => {
    const f = fixture();
    await f.journal.begin(f.session);
    f.running(true);
    const stopping = f.journal.requestedStop(f.session, 'cancelled', 'The user cancelled the run.');
    f.running(false);
    f.journal.event(f.session, { type: 'agent_end', reason: 'complete' });
    await stopping;
    let saved = await f.journal.read(f.session);
    assert.equal(currentRunStop(saved).kind, 'cancelled');
    f.running(false);
    f.journal.event(f.session, { type: 'agent_end', reason: 'aborted' });
    saved = await f.journal.read(f.session);
    assert.equal(saved.stops.length, 1);
    assert.equal(saved.stops[0].reason, 'The user cancelled the run.');
    const cancelledId = saved.current.id;
    await f.journal.begin(f.session);
    assert.notEqual((await f.journal.read(f.session)).current.id, cancelledId);
    assert.equal(currentRunStop(await f.journal.read(f.session)), undefined);
});

test('cancelling a parked question records the explicit cancellation rather than an unknown interruption', async () => {
    const f = fixture();
    await f.journal.begin(f.session);
    f.journal.event(f.session, { type: 'agent_end', reason: 'suspended' });
    await f.journal.flush();
    await f.journal.requestedStop(f.session, 'cancelled', 'The user cancelled the run.');
    f.journal.event(f.session, { type: 'agent_end', reason: 'aborted' });
    const saved = await f.journal.read(f.session);
    assert.equal(saved.stops.length, 1);
    assert.equal(currentRunStop(saved).kind, 'cancelled');
    assert.equal(saved.stops[0].reason, 'The user cancelled the run.');
});

test('terminal non-retryable failures persist before any assistant message and disable direct continuation', async () => {
    const f = fixture();
    f.journal.event(f.session, { type: 'error', error: new Error('Provider rejected the request'), retryable: false });
    const saved = await f.journal.read(f.session);
    assert.equal(saved.stops.length, 1);
    assert.equal(currentRunStop(saved).kind, 'failed');
    assert.equal(saved.stops[0].reason, 'Provider rejected the request');
    assert.equal(saved.stops[0].recoverable, false);
    f.journal.event(f.session, { type: 'error', error: new Error('Later teardown failure') });
    f.journal.event(f.session, { type: 'agent_end', reason: 'error' });
    assert.deepEqual(
        (await f.journal.read(f.session)).stops,
        saved.stops,
        'a trailing cleanup error must not replace the actual terminal cause',
    );
});

for (const wrapped of [false, true]) {
    test(`provider retryability is recovered from the ${wrapped ? 'cause' : 'error'} when the event omits it`, async () => {
        const f = fixture();
        const providerError = Object.assign(new Error('Provider rejected the request'), { isRetryable: false });
        const error = wrapped ? new Error('Provider request failed', { cause: providerError }) : providerError;
        f.journal.event(f.session, { type: 'error', error });
        const saved = await f.journal.read(f.session);
        assert.equal(currentRunStop(saved).kind, 'failed');
        assert.equal(saved.stops[0].reason, error.message);
        assert.equal(saved.stops[0].recoverable, false);
    });
}

test('non-retryable errors remain the terminal cause when teardown fails before agent_end', async () => {
    const f = fixture();
    await f.journal.begin(f.session);
    f.running(true);
    f.journal.event(f.session, { type: 'error', error: new Error('Provider rejection'), retryable: false });
    const terminal = await f.journal.read(f.session);
    assert.equal(terminal.current.state, 'stopped', 'provider rejection must not wait for agent_end');
    assert.equal(terminal.stops[0].recoverable, false);
    const stored = f.values.get(RUN_STATUS_KEY);
    stored.current.runtimeId = 'previous-process';
    f.values.set(RUN_STATUS_KEY, stored);
    const reopened = await new RunStatusJournal(assert.fail).read(f.session);
    assert.equal(reopened.current.state, 'stopped');
    assert.deepEqual(reopened.stops, terminal.stops);
    f.journal.event(f.session, { type: 'error', error: new Error('Cleanup failed') });
    f.running(false);
    f.journal.event(f.session, { type: 'agent_end', reason: 'error' });
    const saved = await f.journal.read(f.session);
    assert.equal(currentRunStop(saved).kind, 'failed');
    assert.equal(saved.stops[0].reason, 'Provider rejection');
    assert.equal(saved.stops[0].recoverable, false);
});

test('lease loss takes precedence over a stale retryable error', async () => {
    const f = fixture();
    await f.journal.begin(f.session);
    f.running(true);
    f.journal.event(f.session, { type: 'error', error: new Error('Transient provider failure'), retryable: true });
    f.running(false);
    f.journal.event(f.session, { type: 'agent_end', reason: 'aborted', abortReason: 'thread-lease-lost' });
    const saved = await f.journal.read(f.session);
    assert.equal(currentRunStop(saved).kind, 'interrupted');
    assert.equal(saved.stops[0].reason, 'The run was interrupted: thread-lease-lost.');
    assert.equal(saved.stops[0].recoverable, false);
});

test('trailing terminal events cannot replace lease loss and agent_start creates a fresh lifecycle', async () => {
    const f = fixture();
    await f.journal.begin(f.session);
    f.journal.event(f.session, { type: 'agent_end', reason: 'aborted', abortReason: 'thread-lease-lost' });
    const saved = await f.journal.read(f.session);
    assert.equal(currentRunStop(saved).recoverable, false);

    for (const reason of ['aborted', 'error', 'complete', 'suspended']) {
        f.journal.event(f.session, { type: 'agent_end', reason });
        assert.deepEqual(await f.journal.read(f.session), saved);
    }

    f.journal.event(f.session, { type: 'agent_start' });
    const next = await f.journal.read(f.session);
    assert.notEqual(next.current.id, saved.current.id);
    assert.equal(next.current.state, 'running');
    assert.deepEqual(next.stops, saved.stops);
});

test('a marker from an earlier runtime becomes one persistent interruption with an honest unknown-cause fallback', async () => {
    const f = fixture();
    await f.journal.begin(f.session);
    const saved = f.values.get(RUN_STATUS_KEY);
    saved.current.runtimeId = 'previous-process';
    f.values.set(RUN_STATUS_KEY, saved);
    const first = await f.journal.read(f.session);
    const second = await f.journal.read(f.session);
    assert.equal(first.stops.length, 1);
    assert.equal(currentRunStop(first).kind, 'interrupted');
    assert.match(first.stops[0].reason, /precise cause is unavailable/);
    assert.deepEqual(second, first);
});

test('controller/runtime closure preserves its known reason and does not close a parked approval as an interruption', async () => {
    const f = fixture();
    await f.journal.begin(f.session);
    await f.journal.interruptResource('workspace', 'The runtime shut down before the run finished.');
    f.journal.event(f.session, { type: 'agent_end', reason: 'aborted' });
    assert.equal(
        currentRunStop(await f.journal.read(f.session)).reason,
        'The runtime shut down before the run finished.',
    );
    await f.journal.begin(f.session);
    f.journal.event(f.session, { type: 'agent_end', reason: 'suspended' });
    f.pending(true);
    await f.journal.interruptResource('workspace', 'closed');
    const saved = await f.journal.read(f.session);
    assert.equal(saved.current.state, 'suspended');
    assert.equal(saved.stops.length, 1);
});

test('native goal pauses remain stopped when the surrounding run reports normal completion', async () => {
    const f = fixture();
    await f.journal.begin(f.session);
    f.journal.event(f.session, {
        type: 'goal_evaluation',
        payload: { status: 'paused', iteration: 3, maxRuns: 3, pausedReason: 'Goal evaluation limit reached' },
    });
    f.journal.event(f.session, { type: 'agent_end', reason: 'complete' });
    const saved = await f.journal.read(f.session);
    assert.equal(saved.stops.length, 1);
    assert.equal(currentRunStop(saved).kind, 'paused');
    assert.equal(saved.stops[0].reason, 'Goal evaluation limit reached');
});

test('legacy native error metadata and incomplete tool-only tails recover reasons without inventing success', async () => {
    const f = fixture();
    const message = {
        id: 'message',
        role: 'assistant',
        createdAt: new Date('2026-01-01T00:00:00Z'),
        content: { parts: [], metadata: { stopReason: 'error', errorMessage: 'Recorded provider failure' } },
    };

    f.messages([message]);
    assert.equal(currentRunStop(await f.journal.read(f.session)).reason, 'Recorded provider failure');

    for (const stopReason of ['tool-calls', 'tool_use']) {
        const incomplete = fixture();
        incomplete.messages([
            {
                ...message,
                content: {
                    format: 2,
                    parts: [
                        {
                            type: 'tool-invocation',
                            toolInvocation: {
                                state: 'result',
                                toolCallId: 'call',
                                toolName: 'read_file',
                                result: 'value',
                            },
                        },
                    ],
                    metadata: { stopReason },
                },
            },
        ]);
        const stop = currentRunStop(await incomplete.journal.read(incomplete.session));
        assert.equal(stop.kind, 'interrupted');
        assert.equal(stop.recoverable, true);
        assert.match(stop.reason, /no recorded completion or precise stop reason/);
    }

    const completed = fixture();
    completed.messages([
        { ...message, content: { parts: [{ type: 'text', text: 'Done' }], metadata: { stopReason: 'stop' } } },
    ]);
    assert.equal(currentRunStop(await completed.journal.read(completed.session)), undefined);
});

test('native memory propagates failed reads and acknowledges journal writes without replacing sibling metadata', async (t) => {
    const storage = new LibSQLStore({ id: 'strict-run-status', url: ':memory:' });
    await storage.init();
    t.after(() => storage.close());
    const memory = new Memory({ storage, options: { semanticRecall: false } });
    await memory.createThread({ threadId: 'thread', resourceId: 'workspace', metadata: { sibling: 'preserved' } });
    const controller = new AgentController({
        includeDefaultGateways: false,
        id: 'strict-settings',
        storage,
        stateSchema: z.object({}),
        modes: [{ id: 'build', defaultModelId: 'openai/gpt-4.1' }],
        memory,
        agent: new Agent({
            id: 'strict-agent',
            name: 'Strict agent',
            instructions: 'Fixture',
            model: 'openai/gpt-4.1',
            memory,
        }),
    });

    await controller.init();
    t.after(() => controller.destroy());
    const session = await controller.createSession({ resourceId: 'workspace', threadId: 'thread' });
    const journal = new RunStatusJournal(assert.fail);
    await journal.begin(session);
    const store = await storage.getStore('memory');
    const before = await memory.getThreadById({ threadId: 'thread' });
    const read = t.mock.method(store, 'getThreadById', async () => {
        throw new Error('Native read failed');
    });

    await assert.rejects(journal.begin(session), /Native read failed/);
    read.mock.restore();
    assert.deepEqual((await memory.getThreadById({ threadId: 'thread' })).metadata, before.metadata);
    const write = t.mock.method(store, 'saveThread', async () => {
        throw new Error('Native write failed');
    });

    await assert.rejects(journal.requestedStop(session, 'paused', 'Native stop'), /Native write failed/);
    await assert.rejects(journal.flush(), /Native write failed/);
    write.mock.restore();
    await journal.flush();
    const saved = await memory.getThreadById({ threadId: 'thread' });
    assert.equal(saved.metadata.sibling, 'preserved');
    assert.equal(saved.metadata[RUN_STATUS_KEY].stops[0].reason, 'Native stop');
});

test('strict request settings serialize concurrent journal and native metadata writes', async (t) => {
    const storage = new LibSQLStore({ id: 'queued-run-status', url: ':memory:' });
    t.after(() => storage.close());
    const memory = new Memory({ storage, options: { semanticRecall: false } });
    const controller = new AgentController({
        includeDefaultGateways: false,
        id: 'queued-settings',
        storage,
        stateSchema: z.object({}),
        modes: [{ id: 'build', defaultModelId: 'openai/gpt-4.1' }],
        memory,
        agent: new Agent({
            id: 'queued-agent',
            name: 'Queued agent',
            instructions: 'Fixture',
            model: 'openai/gpt-4.1',
            memory,
        }),
    });

    await controller.init();
    t.after(() => controller.destroy());
    const session = await controller.createSession({ resourceId: 'workspace', threadId: 'thread' });
    const journal = new RunStatusJournal(assert.fail);
    await journal.begin(session);
    const nativeWrite = session.thread.setSettingOn({ threadId: 'thread', key: 'sibling', value: 'new-value' });
    journal.event(session, { type: 'agent_end', reason: 'complete' });
    await Promise.all([nativeWrite, journal.flush()]);
    const saved = await memory.getThreadById({ threadId: 'thread' });
    assert.equal(saved.metadata.sibling, 'new-value');
    assert.equal(saved.metadata[RUN_STATUS_KEY].current.state, 'complete');
    assert.deepEqual(saved.metadata[RUN_STATUS_KEY].stops, []);
});

test('a failed strict read cannot overwrite an existing journal', async () => {
    const f = fixture();
    await f.journal.begin(f.session);
    await f.journal.requestedStop(f.session, 'paused', 'Original stop');
    const before = structuredClone(f.values.get(RUN_STATUS_KEY));
    const memory = await f.session.getMemory();

    memory.getThreadById = async () => {
        throw new Error('Read unavailable');
    };

    f.session.getMemory = async () => memory;
    await assert.rejects(f.journal.begin(f.session), /Read unavailable/);
    assert.deepEqual(f.values.get(RUN_STATUS_KEY), before);
});

for (const refresh of ['read', 'flush']) {
    test(`a failed pre-dispatch start preserves the current stop through ${refresh} and permits retry`, async () => {
        const f = fixture();
        await f.journal.begin(f.session);
        await f.journal.requestedStop(f.session, 'paused', 'Original pause');
        const stopped = structuredClone(f.values.get(RUN_STATUS_KEY));
        const memory = await f.session.getMemory();
        const write = memory.updateThread;

        memory.updateThread = async () => {
            throw new Error('Start write failed');
        };

        f.session.getMemory = async () => memory;
        await assert.rejects(f.journal.begin(f.session), /Start write failed/);
        memory.updateThread = write;

        if (refresh === 'read') {
            assert.deepEqual(await f.journal.read(f.session), stopped);
        } else {
            await f.journal.flush();
        }

        assert.deepEqual(f.values.get(RUN_STATUS_KEY), stopped);
        assert.equal(await f.journal.begin(f.session), true, 'only the acknowledged retry owns a reservation');
        const started = await f.journal.read(f.session);
        assert.equal(started.current.state, 'running');
        assert.notEqual(started.current.id, stopped.current.id);
        assert.deepEqual(started.stops, stopped.stops);
    });
}

test('a failed accepted native start marker is retained for retry', async () => {
    const f = fixture();
    const memory = await f.session.getMemory();
    const write = memory.updateThread;

    memory.updateThread = async () => {
        throw new Error('Native start write failed');
    };

    f.session.getMemory = async () => memory;
    f.running(true);
    f.journal.event(f.session, { type: 'agent_start' });
    await assert.rejects(f.journal.flush(), /Native start write failed/);
    memory.updateThread = write;
    await f.journal.flush();
    assert.equal((await f.journal.read(f.session)).current.state, 'running');
    assert.match(String(f.errors[0]), /Native start write failed/);
});

for (const retry of ['later event', 'flush']) {
    test(`a rejected terminal write reports failure and preserves the first cause on ${retry}`, async () => {
        const f = fixture();
        await f.journal.begin(f.session);
        f.running(true);
        const memory = await f.session.getMemory();
        const write = memory.updateThread;

        memory.updateThread = async () => {
            throw new Error('Write unavailable');
        };

        f.session.getMemory = async () => memory;
        f.journal.event(f.session, {
            type: 'error',
            error: new Error('Original guard cause'),
            finishReason: 'tripwire',
        });
        await assert.rejects(f.journal.flush(), /Write unavailable/);
        assert.match(String(f.errors[0]), /Write unavailable/);
        assert.equal(f.values.get(RUN_STATUS_KEY).current.state, 'running');
        memory.updateThread = write;

        if (retry === 'later event') {
            f.journal.event(f.session, { type: 'error', error: new Error('Cleanup failure') });
        }

        await f.journal.flush();
        const reopened = new RunStatusJournal(assert.fail);
        const saved = await reopened.read(f.session);
        assert.equal(saved.current.state, 'stopped');
        assert.equal(saved.stops.length, 1);
        assert.equal(saved.stops[0].reason, 'Original guard cause');
    });
}

for (const failure of ['invalid metadata', 'write failure']) {
    test(`resource interruption reports ${failure} and continues with subsequent matching sessions`, async () => {
        const failed = fixture();
        const healthy = fixture();
        const unrelated = fixture();
        const errors = [];
        const cleanup = new RunStatusJournal((error) => errors.push(error));
        healthy.session.thread.getId = () => 'healthy';
        unrelated.session.thread.getId = () => 'unrelated';
        unrelated.session.identity.getResourceId = () => 'other-workspace';
        const otherMemory = await unrelated.session.getMemory();
        const readOther = otherMemory.getThreadById;
        otherMemory.getThreadById = async () => ({ ...(await readOther()), resourceId: 'other-workspace' });
        unrelated.session.getMemory = async () => otherMemory;
        await cleanup.begin(failed.session);
        await cleanup.begin(healthy.session);
        await cleanup.begin(unrelated.session);
        const expected = new Error('Interruption write failed');
        const memory = await failed.session.getMemory();

        if (failure === 'invalid metadata') {
            failed.values.set(RUN_STATUS_KEY, { version: 'invalid' });
        } else {
            memory.updateThread = async () => {
                throw expected;
            };
        }

        failed.session.getMemory = async () => memory;
        await cleanup.interruptResource('workspace', 'Workspace closed');
        assert.equal(errors.length, 1);
        assert.match(
            String(errors[0]),
            failure === 'invalid metadata' ? /Stored run status is invalid/ : /Interruption write failed/,
        );
        const saved = await cleanup.read(healthy.session);
        assert.equal(saved.current.state, 'stopped');
        assert.equal(saved.stops[0].reason, 'Workspace closed');
        assert.equal((await cleanup.read(unrelated.session)).current.state, 'running');
        await cleanup.interruptResource('workspace', 'Repeated close');
        assert.equal(errors.length, 1, 'failed sessions must be released after reporting their failure');
        assert.deepEqual((await cleanup.read(healthy.session)).stops, saved.stops);
        await cleanup.interruptResource(undefined, 'Runtime shutdown');
        assert.equal((await cleanup.read(unrelated.session)).stops[0].reason, 'Runtime shutdown');
    });
}
