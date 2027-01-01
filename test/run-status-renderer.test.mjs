import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const server = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
});

after(() => server.close());
const { SessionConnection } = await server.ssrLoadModule('/src/renderer/hooks/useSession.ts');
const { RunStops } = await server.ssrLoadModule('/src/renderer/components/RunStops.tsx');
const reason =
    'Execution paused: the 10-token budget was exhausted (24 reported input/output tokens since the latest user message).';

async function fixture(t, onError = assert.fail, statusError) {
    let onEvent;
    let snapshot = {
        version: 1,
        current: { id: 'stop', runtimeId: 'runtime', state: 'stopped', startedAt: '2026-01-01T00:00:00Z' },
        stops: [{ id: 'stop', kind: 'paused', reason, recoverable: true, stoppedAt: '2026-01-01T00:01:00Z' }],
    };
    let request = Promise.withResolvers();
    const requests = [];
    const tasks = [
        {
            id: 'work',
            content: 'Finish the pending work',
            status: 'in_progress',
            activeForm: 'Finishing the pending work',
        },
    ];
    const messages = [
        {
            id: 'user',
            role: 'user',
            createdAt: new Date('2026-01-01T00:00:00Z'),
            content: { format: 2, parts: [{ type: 'text', text: 'Original request' }] },
        },
    ];
    // Only transport/state responses are faked; real connection locking, snapshots, errors and component markup run.
    const session = {
        state: async () => ({ tasks, modelId: 'mock/scripted' }),
        listMessages: async () => ({ messages }),
        getPermissions: async () => ({}),
        subscribe: async (options) => {
            onEvent = options.onEvent;

            return { unsubscribe() {} };
        },
    };
    const api = {
        mastra: { getAgentController: () => ({ session: () => session }) },
        resumeSession: async () => undefined,
        goal: async () => null,
        sessionRouting: async () => ({ turns: [] }),
        contextWindow: async () => null,
        runStatus: async () => {
            if (statusError) {
                throw statusError;
            }

            return structuredClone(snapshot);
        },
        continueSession: async (...args) => {
            requests.push(args);
            await request.promise;
        },
    };
    const connection = new SessionConnection(api, {
        controllerId: 'controller',
        threadId: 'thread',
        workspacePath: '/workspace',
        onChanged() {},
        onError,
    });

    t.after(() => connection.close());
    await connection.open();

    return {
        connection,
        requests,
        tasks,
        messages,
        event: (event) => onEvent(event),
        get request() {
            return request;
        },
        retry: () => {
            request = Promise.withResolvers();
        },
        snapshot: (value) => {
            statusError = undefined;
            snapshot = value;
        },
        markup: (blocked = false) =>
            renderToStaticMarkup(createElement(RunStops, { connection, view: connection.view.state, blocked })),
    };
}

for (const failure of ['Stored run status is invalid', 'Legacy stop persistence failed']) {
    test(`diagnostic failure preserves history and event connection: ${failure}`, { timeout: 10000 }, async (t) => {
        const f = await fixture(t, assert.fail, new Error(failure));
        assert.equal(f.connection.view.state.status, 'live');
        assert.deepEqual(f.connection.view.state.messages, f.messages);
        assert.equal(f.connection.view.state.runStatus, null);
        assert.match(f.markup(), /Run status unavailable/);
        assert.ok(f.markup().includes(failure));
        assert.doesNotMatch(f.markup(), /Continue stopped session/);
        f.event({ type: 'agent_start' });
        assert.equal(f.connection.view.state.running, true, 'the event subscription must remain active');
        const refreshed = Promise.withResolvers();
        const unsubscribe = f.connection.view.subscribe(() => {
            if (f.connection.view.state.runStatus?.current?.state === 'complete') {
                refreshed.resolve();
            }
        });

        t.after(unsubscribe);
        f.snapshot({ version: 1, current: { id: 'new-run', state: 'complete' }, stops: [] });
        f.event({ type: 'agent_end', reason: 'complete' });
        await refreshed.promise;
        assert.equal(f.connection.view.state.running, false);
        assert.equal(f.connection.view.state.runStatusError, undefined);
        assert.doesNotMatch(f.markup(), /Run status unavailable/);
        assert.deepEqual(f.connection.view.state.messages, f.messages);
    });
}

test('restored reasons render once with cumulative-token help and an accessible Continue action', async (t) => {
    const f = await fixture(t);
    const markup = f.markup();
    assert.equal(markup.split(reason).length - 1, 1);
    assert.match(markup, /The run stopped/);
    assert.match(markup, /including repeated and cached input/);
    assert.match(markup, /not context-window occupancy/);
    assert.match(markup, /aria-label="Continue stopped session"/);
    assert.match(markup, />Continue<\/button>/);
});

test('continuation shows pending feedback, suppresses duplicate submissions, retains retryable failure and preserves session state', async (t) => {
    const f = await fixture(t);
    const first = f.connection.continueRun('stop');
    await f.connection.continueRun('stop');
    assert.deepEqual(f.requests, [['thread', 'stop', '/workspace']]);
    let markup = f.markup();
    assert.match(markup, /aria-busy="true" disabled/);
    assert.match(markup, /Starting continuation/);
    f.request.reject(new Error('Network unavailable'));
    await assert.rejects(first, /Network unavailable/);
    markup = f.markup();
    assert.match(markup, /Continuation failed: Network unavailable/);
    assert.match(markup, /You can retry/);
    assert.doesNotMatch(markup, /aria-busy="true"/);
    assert.equal(f.connection.view.state.runStatus.stops.length, 1);
    assert.deepEqual(f.connection.view.state.tasks, f.tasks);
    assert.deepEqual(f.connection.view.state.messages, f.messages);
    assert.equal(f.connection.view.state.modelId, 'mock/scripted');
    f.retry();
    const second = f.connection.continueRun('stop');
    f.event({ type: 'agent_start' });
    assert.doesNotMatch(f.markup(), /aria-label="Continue stopped session"/);
    f.snapshot({
        version: 1,
        current: { id: 'continued', runtimeId: 'runtime', state: 'running', startedAt: '2026-01-01T00:02:00Z' },
        stops: f.connection.view.state.runStatus.stops,
    });
    f.request.resolve();
    await second;
    assert.equal(f.requests.length, 2);
    assert.equal(f.connection.view.state.continuing, false);
    assert.equal(f.connection.view.state.runStatus.stops.length, 1);
    assert.match(f.markup(), /Earlier run paused/);
    assert.doesNotMatch(f.markup(), /The run stopped|aria-label="Continue stopped session"/);
});

test('pending approvals and unrecoverable reasons explain why direct continuation is unavailable', async (t) => {
    const f = await fixture(t);
    assert.match(f.markup(true), /disabled/);
    assert.match(f.markup(true), /Resolve the pending approval or question/);
    f.connection.view.set((view) => ({
        runStatus: { ...view.runStatus, stops: view.runStatus.stops.map((stop) => ({ ...stop, recoverable: false })) },
    }));
    assert.doesNotMatch(f.markup(), /aria-label="Continue stopped session"/);
    assert.match(f.markup(), /Continuation is unavailable/);
});

test('fallback errors appear only for inactive runs without recorded completion or a persisted stop', async (t) => {
    const f = await fixture(t);
    const error = 'Stale provider failure';
    const current = {
        id: 'run',
        runtimeId: 'runtime',
        startedAt: '2026-01-01T00:00:00Z',
        state: 'running',
    };

    for (const scenario of [
        { name: 'active run', running: true, current, visible: false },
        { name: 'recorded success', running: false, current: { ...current, state: 'complete' }, visible: false },
        { name: 'inactive incomplete run', running: false, current, visible: true },
        { name: 'legacy session without a marker', running: false, current: null, visible: true },
    ]) {
        f.connection.view.set(() => ({
            running: scenario.running,
            runError: error,
            runStatus: { version: 1, current: scenario.current, stops: [] },
        }));
        const markup = f.markup();
        assert.equal(markup.includes(error), scenario.visible, scenario.name);
        assert.equal(markup.includes('The run stopped'), scenario.visible, scenario.name);
    }
});

test('retryable provider events do not mislabel an active retry as a stopped run', async (t) => {
    const f = await fixture(t);
    f.event({ type: 'agent_start' });
    f.event({ type: 'error', error: { message: 'Provider is retrying' }, retryable: true });
    assert.equal(f.connection.view.state.runError, undefined);
    assert.equal(f.connection.view.state.running, true);
    assert.doesNotMatch(f.markup(), /Provider is retrying/);
});

for (const terminal of [
    { kind: 'paused', reason, recoverable: true, event: { finishReason: 'tripwire' } },
    {
        kind: 'failed',
        reason: 'Provider rejected the request',
        recoverable: false,
        event: { retryable: false },
    },
]) {
    test(
        `a persisted ${terminal.kind} reason appears before agent_end while continuation remains blocked`,
        { timeout: 10000 },
        async (t) => {
            const errors = [];
            const f = await fixture(t, (error) => errors.push(error));
            const running = {
                version: 1,
                current: { id: 'active', runtimeId: 'runtime', state: 'running', startedAt: '2026-01-01T00:02:00Z' },
                stops: [],
            };

            f.connection.view.set({ runStatus: running });
            f.event({ type: 'agent_start' });
            const stopped = {
                ...running,
                current: { ...running.current, state: 'stopped' },
                stops: [
                    {
                        id: 'active',
                        kind: terminal.kind,
                        reason: terminal.reason,
                        recoverable: terminal.recoverable,
                        stoppedAt: '2026-01-01T00:03:00Z',
                    },
                ],
            };

            // Only the API/event transport is faked: the runtime journal has finalized,
            // but native teardown never sends agent_end. Real connection reload and markup run.
            f.snapshot(stopped);
            const applied = Promise.withResolvers();
            t.after(
                f.connection.view.subscribe(() => {
                    if (f.connection.view.state.runStatus?.current?.state === 'stopped') {
                        applied.resolve();
                    }
                }),
            );
            f.event({ type: 'error', error: { message: terminal.reason }, ...terminal.event });
            await applied.promise;
            assert.deepEqual(f.connection.view.state.runStatus, stopped);
            assert.equal(
                f.connection.view.state.running,
                true,
                'refreshing the stop must not mark native teardown idle',
            );
            assert.equal(f.markup().split(terminal.reason).length - 1, 1);
            assert.match(f.markup(), /The run stopped/);
            assert.doesNotMatch(f.markup(), /Earlier run/);
            assert.doesNotMatch(f.markup(), /aria-label="Continue stopped session"/);
            await f.connection.continueRun('active');
            assert.deepEqual(f.requests, [], 'continuation must not start before native execution settles');
            assert.deepEqual(errors, [terminal.reason]);
        },
    );
}
