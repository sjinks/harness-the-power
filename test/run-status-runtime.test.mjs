import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LibSQLStore } from '@mastra/libsql';
import { CONTINUATION_PROMPT, RUN_STATUS_KEY, currentRunStop } from '../dist/shared/run-status.js';
import { queuedMessageId } from '../dist/shared/queued-messages.js';
import { observe, startRuntime } from './helpers/runtime.mjs';

async function fixture(t, nodeArgs = []) {
    const home = await mkdtemp(join(tmpdir(), 'htp-stop-status-'));
    const workspace = join(home, 'workspace');
    await mkdir(join(workspace, 'src/feature'), { recursive: true });
    await writeFile(join(workspace, 'src/feature/feature.ts'), 'export const value = 1;\n');
    const env = { HOME: home, COPILOT_HOME: join(home, 'copilot'), HTP_DATA_DIR: join(home, 'data') };
    let runtime = await startRuntime({ env, nodeArgs });
    const opened = await runtime.call('POST', '/htp/workspaces/open', { path: workspace, trusted: true });
    const session = await runtime.call('POST', '/htp/sessions', { workspacePath: workspace, modelId: 'mock/scripted' });
    const query = `?workspace=${encodeURIComponent(workspace)}`;
    t.after(async () => {
        await runtime?.stop();
        await rm(home, { recursive: true, force: true });
    });

    return {
        home,
        dataDir: join(home, 'data'),
        workspace,
        session,
        query,
        controllerId: opened.controllerId,
        get runtime() {
            return runtime;
        },
        status: () => runtime.call('GET', `/htp/sessions/${session.id}/run-status${query}`),
        settings: (value) => runtime.call('PUT', '/htp/settings', value),
        send: (content) =>
            runtime.call('POST', `/htp/sessions/${session.id}/messages`, { workspacePath: workspace, content }),
        async restart() {
            await runtime.stop();
            runtime = undefined;
            runtime = await startRuntime({ env, nodeArgs });
            await runtime.call('POST', '/htp/workspaces/open', { path: workspace, trusted: true });
        },
    };
}

test('queued dispatch failures preserve the previous stop and allow undelivered steering to be retried', async (t) => {
    // Inject named admission failures and one run handoff. The HTTP runtime, queue and run journal stay real.
    const preload = `
        import { Agent } from ${JSON.stringify(import.meta.resolve('@mastra/core/agent'))};
        import { Session } from ${JSON.stringify(import.meta.resolve('@mastra/core/agent-controller'))};
        const queue = Agent.prototype.queueSignal;
        let rejectAbort = false;
        let handoffId;
        let session;
        Agent.prototype.queueSignal = function (signal, target) {
            if (signal.contents === 'Reject queued dispatch') {
                return { accepted: Promise.reject(new Error('Fixture queue admission failure')) };
            }
            if (signal.contents === 'Retry steering fixture') rejectAbort = true;
            if (signal.contents === 'Run-change steering fixture') handoffId = signal.id;
            return queue.call(this, signal, target);
        };
        const abort = Session.prototype.abort;
        const cancel = Agent.prototype.cancelQueuedMessages;
        Agent.prototype.cancelQueuedMessages = async function (target) {
            const result = await cancel.call(this, target);
            if (!result.cancelledSignalIds.includes(handoffId)) return result;
            handoffId = undefined;
            const started = Promise.withResolvers();
            const timeout = AbortSignal.timeout(10000);
            timeout.addEventListener('abort', () => started.reject(timeout.reason), { once: true });
            const unsubscribe = session.subscribe((event) => {
                if (event.type === 'agent_start') started.resolve();
            });
            try {
                await abort.call(session);
                await started.promise;
            } finally {
                unsubscribe();
            }
            return result;
        };
        Session.prototype.abort = function (...args) {
            if (rejectAbort) {
                rejectAbort = false;
                return Promise.reject(new Error('Fixture interruption failure'));
            }
            return abort.apply(this, args);
        };
        const send = Session.prototype.sendSignal;
        let firstSteer = true;
        Session.prototype.sendSignal = function (signal, options) {
            session = this;
            if (firstSteer && signal.content === 'Retry steering fixture') {
                firstSteer = false;
                return { accepted: Promise.reject(new Error('Fixture steering admission failure')) };
            }
            return send.call(this, signal, options);
        };
    `;
    const f = await fixture(t, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`]);
    await f.settings({ executionMaxSteps: 1, executionStagnantSteps: 0 });
    const observed = observe(f.runtime.client, f.controllerId, f.session.id);
    t.after(() => observed.close());
    await f.send('[mock:inspect]');
    const paused = await observed.waitFor((event) => event.type === 'agent_end');
    const previous = currentRunStop(await f.status());
    assert.equal(previous?.kind, 'paused');
    const send = (content, queue, queuedMessageId) =>
        f.runtime.call(
            'POST',
            `/htp/sessions/${f.session.id}/messages`,
            { workspacePath: f.workspace, content, queue, steer: !queue, queuedMessageId },
            { raw: true },
        );
    const snapshot = () => f.runtime.call('GET', `/htp/sessions/${f.session.id}/queued-messages${f.query}`);
    const failedQueue = await send('Reject queued dispatch', true, queuedMessageId());
    assert.equal(failedQueue.status, 500);
    assert.equal(currentRunStop(await f.status())?.id, previous.id);
    assert.deepEqual(await snapshot(), []);

    await f.settings({ executionMaxSteps: 0 });
    await f.send('[mock:slow]');
    await observed.waitFor((event) => event.type === 'message_update' && event.event.type === 'text-delta');
    const id = queuedMessageId();
    const text = 'Retry steering fixture';
    assert.equal((await send(text, true, id)).status, 200);
    assert.equal((await send(text, false, id)).status, 409);
    assert.deepEqual(await snapshot(), [{ id, text, retry: true }]);
    assert.ok(!observed.events.some((event) => event !== paused && event.type === 'agent_end'));
    assert.equal((await send(text, false, id)).status, 409);
    await observed.waitFor((event) => event !== paused && event.type === 'agent_end' && event.reason === 'aborted');
    assert.deepEqual(await snapshot(), [{ id, text, retry: true }]);
    const routers = join(f.home, '.agents', 'model-routers');
    await mkdir(routers, { recursive: true });
    await writeFile(
        join(routers, 'retry.model-router.yaml'),
        'version: 1\ndisplay-name: Retry router\nroutes:\n  - name: retry\n    model: mock/alternate\n',
    );
    const selection = await f.runtime.call(
        'PUT',
        `/htp/sessions/${f.session.id}/selection${f.query}`,
        {
            selection: { kind: 'router', routerId: 'router:retry' },
        },
        { raw: true },
    );

    assert.equal(selection.status, 200, JSON.stringify(selection.body));
    assert.equal((await send(text, false, id)).status, 200);
    await observed.waitFor(
        (event) =>
            event.type === 'message_start' &&
            event.message.content.parts.some(
                (part) => part.type === 'data-user-message' && part.data.contents === text,
            ),
    );
    await observed.waitFor((event) => event !== paused && event.type === 'agent_end' && event.reason === 'complete');
    assert.deepEqual(await snapshot(), []);
    const routing = await f.runtime.call('GET', `/htp/sessions/${f.session.id}/routing${f.query}`);
    assert.equal(routing.decision?.routeName, 'retry');

    const since = observed.events.length;
    await f.send('Old turn [mock:slow]');
    await observed.waitFor((event) => observed.events.indexOf(event) >= since && event.type === 'agent_start');
    const moved = queuedMessageId();
    const retained = queuedMessageId();
    const toSteer = 'Run-change steering fixture';
    assert.equal((await send(toSteer, true, moved)).status, 200);
    assert.equal((await send('Retained turn [mock:slow]', true, retained)).status, 200);
    const changed = await send(toSteer, false, moved);
    assert.equal(changed.status, 409);
    await observed.waitFor((event) => event.type === 'message_start' && event.message.id === retained);
    assert.deepEqual(await snapshot(), [{ id: moved, text: toSteer, retry: true }]);
    assert.equal(observed.events.slice(since).filter((event) => event.type === 'agent_end').length, 1);
    await f.runtime.call('POST', `/htp/sessions/${f.session.id}/abort${f.query}`, {});
});

for (const scenario of [
    {
        name: 'step',
        settings: { executionMaxSteps: 1, executionMaxTokens: 0, executionStagnantSteps: 0 },
        directive: 'inspect',
        reason: /1-step budget was exhausted \(1 observed steps/,
    },
    {
        name: 'token',
        settings: { executionMaxSteps: 20, executionMaxTokens: 1, executionStagnantSteps: 0 },
        directive: 'inspect',
        reason: /1-token budget was exhausted \(\d+ reported input\/output tokens/,
    },
    {
        name: 'stagnation',
        settings: { executionMaxSteps: 20, executionMaxTokens: 0, executionStagnantSteps: 2 },
        directive: 'repeat-read',
        reason: /Execution stalled: 2 evidence steps.*configured stagnation limit: 2/,
    },
]) {
    test(
        `${scenario.name} pauses persist and one continuation after reload renews execution without duplicating history`,
        { timeout: 90000 },
        async (t) => {
            const f = await fixture(t);
            await f.settings(scenario.settings);
            const original = `Inspect the outstanding fixture [mock:${scenario.directive}]`;
            const observed = observe(f.runtime.client, f.controllerId, f.session.id);

            try {
                await f.send(original);
                await observed.waitFor((event) => event.type === 'agent_end', { label: 'guard pause' });
            } finally {
                observed.close();
            }

            const paused = await f.status();
            assert.deepEqual(
                observed.events.filter((event) => event.type === 'tool_end' && event.isError),
                [],
                'the guard fixture must exercise successful real reads, not missing-tool errors',
            );
            assert.equal(paused.stops.length, 1);
            assert.equal(currentRunStop(paused).kind, 'paused');
            assert.match(paused.stops[0].reason, scenario.reason);
            const stopId = paused.stops[0].id;
            await f.restart();
            assert.deepEqual(
                await f.status(),
                paused,
                'the persisted reason must not depend on a final model response',
            );
            const next = observe(f.runtime.client, f.controllerId, f.session.id);

            try {
                const responses = await Promise.all(
                    [1, 2].map(() =>
                        f.runtime.call(
                            'POST',
                            `/htp/sessions/${f.session.id}/continue${f.query}`,
                            { stopId },
                            { raw: true },
                        ),
                    ),
                );

                assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
                const end = await next.waitFor((event) => event.type === 'agent_end', {
                    label: 'explicit continuation',
                });

                assert.equal(end.reason, 'complete', 'fresh execution must not immediately trip the exhausted budget');
            } finally {
                next.close();
            }

            const continued = await f.status();
            assert.equal(continued.current.state, 'complete');
            assert.notEqual(continued.current.id, stopId);
            assert.deepEqual(continued.stops, paused.stops, 'old stop history remains identifiable after recovery');
            const client = f.runtime.client.getAgentController(f.controllerId).session(f.session.id);
            const page = await client.listMessages(f.session.id);
            const messages = Array.isArray(page) ? page : page.messages;
            const userTexts = messages
                .filter((message) => message.role === 'user' || (message.role === 'signal' && message.type === 'user'))
                .flatMap((message) => message.content.parts)
                .map((part) => part.text);

            assert.equal(userTexts.filter((text) => text === CONTINUATION_PROMPT).length, 1);
            assert.ok(userTexts.includes(original));
            assert.equal((await client.state()).modelId, 'mock/scripted');
            const stale = await f.runtime.call(
                'POST',
                `/htp/sessions/${f.session.id}/continue${f.query}`,
                { stopId },
                { raw: true },
            );

            assert.equal(stale.status, 409);
            // Native thread metadata is the durable source also included by diagnostic exports.
            const store = new LibSQLStore({ id: 'stop-status-verification', url: `file:${join(f.dataDir, 'htp.db')}` });

            try {
                const memory = await store.getStore('memory');
                const thread = await memory.getThreadById({ threadId: f.session.id });
                assert.deepEqual(thread.metadata[RUN_STATUS_KEY].stops, continued.stops);
            } finally {
                await store.close();
            }
        },
    );
}

test(
    'user cancellation and graceful runtime interruption retain distinct reasons, and pending approvals block Continue',
    { timeout: 90000 },
    async (t) => {
        const f = await fixture(t);
        await f.settings({ executionMaxSteps: 0, executionMaxTokens: 0, executionStagnantSteps: 0 });
        const running = observe(f.runtime.client, f.controllerId, f.session.id);

        try {
            await f.send('Work slowly [mock:slow]');
            await running.waitFor((event) => event.type === 'message_start' && event.message.role === 'assistant', {
                label: 'streaming reply',
            });
            await f.runtime.call('POST', `/htp/sessions/${f.session.id}/abort${f.query}`, {});
            await running.waitFor((event) => event.type === 'agent_end', { label: 'user cancellation' });
        } finally {
            running.close();
        }

        const cancelled = await f.status();
        assert.equal(currentRunStop(cancelled).kind, 'cancelled');
        assert.equal(currentRunStop(cancelled).reason, 'The user cancelled the run.');
        const waiting = observe(f.runtime.client, f.controllerId, f.session.id);

        try {
            await f.send('Run the fixture command [mock:command]');
            await waiting.waitFor((event) => event.type === 'tool_approval_required', { label: 'pending approval' });
            const blocked = await f.runtime.call(
                'POST',
                `/htp/sessions/${f.session.id}/continue${f.query}`,
                { stopId: cancelled.current.id },
                { raw: true },
            );

            assert.equal(blocked.status, 409);
            assert.match(JSON.stringify(blocked.body), /pending approvals|current run/);
            await f.runtime.call('POST', `/htp/sessions/${f.session.id}/abort${f.query}`, {});
            await waiting.waitFor((event) => event.type === 'agent_end', { label: 'approval cancellation' });
        } finally {
            waiting.close();
        }

        const interrupted = observe(f.runtime.client, f.controllerId, f.session.id);

        try {
            await f.send('Another slow reply [mock:slow]');
            await interrupted.waitFor((event) => event.type === 'message_start' && event.message.role === 'assistant', {
                label: 'interrupted reply',
            });
        } finally {
            interrupted.close();
        }

        await f.restart();
        const saved = await f.status();
        assert.equal(currentRunStop(saved).kind, 'interrupted');
        assert.match(currentRunStop(saved).reason, /runtime shut down/);
        assert.equal(saved.stops.filter((stop) => stop.kind === 'cancelled').length, 2);
        assert.equal(saved.stops.filter((stop) => stop.kind === 'interrupted').length, 1);
    },
);
