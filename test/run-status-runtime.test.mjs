import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LibSQLStore } from '@mastra/libsql';
import { CONTINUATION_PROMPT, RUN_STATUS_KEY, currentRunStop } from '../dist/shared/run-status.js';
import { observe, startRuntime } from './helpers/runtime.mjs';

async function fixture(t) {
    const home = await mkdtemp(join(tmpdir(), 'htp-stop-status-'));
    const workspace = join(home, 'workspace');
    await mkdir(join(workspace, 'src/feature'), { recursive: true });
    await writeFile(join(workspace, 'src/feature/feature.ts'), 'export const value = 1;\n');
    const env = { HOME: home, COPILOT_HOME: join(home, 'copilot'), HTP_DATA_DIR: join(home, 'data') };
    let runtime = await startRuntime({ env });
    const opened = await runtime.call('POST', '/htp/workspaces/open', { path: workspace, trusted: true });
    const session = await runtime.call('POST', '/htp/sessions', { workspacePath: workspace, modelId: 'mock/scripted' });
    const query = `?workspace=${encodeURIComponent(workspace)}`;
    t.after(async () => {
        await runtime?.stop();
        await rm(home, { recursive: true, force: true });
    });
    return {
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
            runtime = await startRuntime({ env });
            await runtime.call('POST', '/htp/workspaces/open', { path: workspace, trusted: true });
        },
    };
}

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
