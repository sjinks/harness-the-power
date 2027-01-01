import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createClient } from '@libsql/client';
import { A2aService } from '../dist/runtime/integrations/a2a/service.js';
import { RunStatusJournal } from '../dist/runtime/run-status.js';
import { startRuntime } from '../dist/runtime/runtime.js';

const { Request } = globalThis;
const message = {
    message: { messageId: 'boundary-message', role: 'user', parts: [{ kind: 'text', text: 'Boundary task' }] },
};

async function runtimeFixture(t) {
    const directory = await mkdtemp(join(tmpdir(), 'htp-a2a-boundary-'));
    const workspacePath = join(directory, 'workspace');
    await mkdir(join(workspacePath, '.github', 'agents'), { recursive: true });
    await writeFile(
        join(workspacePath, '.github', 'agents', 'reviewer.agent.md'),
        '---\nname: Reviewer\ndescription: Boundary fixture\nmodel: mock/scripted\ntools: []\n---\nReview fixture.\n',
    );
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
    // Only external catalog discovery is replaced; local HTTP, WorkspaceManager and storage remain real.
    const originalFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (url, init) => {
        const hostname = new URL(typeof url === 'string' || url instanceof URL ? url : url.url).hostname;

        return hostname === '127.0.0.1' || hostname === 'localhost'
            ? originalFetch(url, init)
            : Promise.resolve(globalThis.Response.json({ providers: {} }));
    });
    runtime = await startRuntime({
        token: 'boundary-fixture',
        rendererOrigin: 'http://localhost',
        dataDir: directory,
        appRoot: directory,
    });
    const manager = runtime.services.workspaces;
    const workspace = await manager.open(workspacePath, { trusted: true });

    return { directory, runtime, manager, workspace, workspacePath };
}

async function serviceFixture(t, f) {
    const dataDir = await mkdtemp(join(f.directory, 'service-'));
    const service = await A2aService.create({ workspaces: f.manager, dataDir });
    t.after(() => service.close());
    await service.publish({
        id: 'fixture',
        workspacePath: f.workspacePath,
        name: 'Fixture',
        internalAgentId: 'agent:reviewer',
    });
    await service.configure({ enabled: true, requireAuthentication: false });
    const sends = [];
    let live;
    const createSession = f.manager.createSession.bind(f.manager);
    t.mock.method(f.manager, 'createSession', async (...args) => {
        const created = await createSession(...args);
        live = await f.workspace.built.controller.getSession(created.id);
        // Isolate the native handoff: no provider/tool execution, but all manager preparation runs for real.
        t.mock.method(live, 'sendMessage', async (input) => sends.push(input.content));

        return created;
    });
    const rpc = async (method, params, token) =>
        (
            await service.handle(
                new Request('http://127.0.0.1/api/a2a/fixture', {
                    method: 'POST',
                    headers: {
                        'content-type': 'application/json',
                        ...(token ? { authorization: `Bearer ${token}` } : {}),
                    },
                    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
                }),
            )
        ).json();

    return {
        service,
        rpc,
        sends,
        get live() {
            return live;
        },
    };
}

test('WorkspaceManager final dispatch and cancellation preserve A2A ownership', async (t) => {
    const f = await runtimeFixture(t);

    for (const change of ['publication', 'trust', 'agent availability', 'agent selection']) {
        await t.test(`final dispatch rejects changed ${change} after the final journal await`, async (t) => {
            const s = await serviceFixture(t, f);
            const entered = Promise.withResolvers();
            const release = Promise.withResolvers();
            // Deliberately stop the last preparation await, later than the former beforeSend callback.
            t.mock.method(RunStatusJournal.prototype, 'begin', async () => {
                entered.resolve();
                await release.promise;
            });
            t.after(() => release.resolve());
            const sending = s.rpc('message/send', message);
            await entered.promise;

            if (change === 'publication') {
                await s.service.unpublish('fixture');
            } else if (change === 'trust') {
                f.workspace.trusted = false;
                t.after(() => {
                    f.workspace.trusted = true;
                });
            } else if (change === 'agent availability') {
                const agent = f.workspace.customizations.agents.find((agent) => agent.id === 'agent:reviewer');
                agent.disabledByUser = true;
                t.after(() => {
                    agent.disabledByUser = false;
                });
            } else {
                t.mock.method(s.live.mode, 'get', () => 'ask');
            }

            release.resolve();
            const rejected = await sending;
            assert.equal(rejected.error.code, -32003);
            assert.deepEqual(s.sends, [], 'revoked dispatch must never reach native sendMessage');
        });
    }

    await t.test('unchanged binding dispatches normally after preparation', async (t) => {
        const s = await serviceFixture(t, f);
        const accepted = await s.rpc('message/send', message);
        assert.equal(accepted.result.status.state, 'working');
        assert.deepEqual(s.sends, ['Boundary task']);
        assert.equal(f.manager.dispatchGeneration(s.live), 1);
    });

    await t.test('cancellation waits for a preparing local send and cannot abort its newer generation', async (t) => {
        const s = await serviceFixture(t, f);
        const accepted = await s.rpc('message/send', message);
        const abort = t.mock.method(s.live, 'abort', async () => undefined);
        const entered = Promise.withResolvers();
        const release = Promise.withResolvers();
        t.mock.method(RunStatusJournal.prototype, 'begin', async () => {
            entered.resolve();
            await release.promise;
        });
        t.after(() => release.resolve());
        const local = f.manager.sendMessage(f.workspacePath, s.live.thread.getId(), 'Unrelated local task');
        await entered.promise;
        const cancellation = s.rpc('tasks/cancel', { id: accepted.result.id });
        await setImmediate();
        assert.equal(abort.mock.callCount(), 0, 'abort cannot interleave with local preparation');
        release.resolve();
        await local;
        assert.equal((await cancellation).error.code, -32003);
        assert.equal(abort.mock.callCount(), 0, 'the new local generation must remain untouched');
        assert.deepEqual(s.sends, ['Boundary task', 'Unrelated local task']);
        assert.equal(f.manager.dispatchGeneration(s.live), 2);
    });

    await t.test('revocation while cancellation waits prevents the final abort', async (t) => {
        const s = await serviceFixture(t, f);
        const caller = await s.service.issueCaller({ name: 'Cancelable caller', agentIds: ['fixture'] });
        await s.service.configure({ enabled: true, requireAuthentication: true });
        const accepted = await s.rpc('message/send', message, caller.token);
        const abort = t.mock.method(s.live, 'abort', async () => undefined);
        const entered = Promise.withResolvers();
        const release = Promise.withResolvers();
        const abortSessionIf = f.manager.abortSessionIf.bind(f.manager);
        // Gate admission to the real conditional abort, without replacing its ownership predicate.
        t.mock.method(f.manager, 'abortSessionIf', async (...args) => {
            entered.resolve();
            await release.promise;

            return abortSessionIf(...args);
        });
        t.after(() => release.resolve());
        const cancellation = s.rpc('tasks/cancel', { id: accepted.result.id }, caller.token);
        await entered.promise;
        await s.service.revokeCaller(caller.id);
        release.resolve();
        assert.equal((await cancellation).error.code, -32003);
        assert.equal(abort.mock.callCount(), 0, 'revoked caller must not abort even its own dispatch');
    });

    await t.test('current-generation cancellation settles before a later local send can dispatch', async (t) => {
        const s = await serviceFixture(t, f);
        const accepted = await s.rpc('message/send', message);
        const entered = Promise.withResolvers();
        const release = Promise.withResolvers();
        const abort = t.mock.method(s.live, 'abort', async () => {
            entered.resolve();
            await release.promise;
        });

        t.after(() => release.resolve());
        const cancellation = s.rpc('tasks/cancel', { id: accepted.result.id });
        await entered.promise;
        const local = f.manager.sendMessage(f.workspacePath, s.live.thread.getId(), 'Later local task');
        await setImmediate();
        assert.deepEqual(s.sends, ['Boundary task'], 'local dispatch must wait for conditional abort settlement');
        release.resolve();
        assert.equal((await cancellation).result.status.state, 'canceled');
        await local;
        assert.equal(abort.mock.callCount(), 1);
        assert.deepEqual(s.sends, ['Boundary task', 'Later local task']);
    });
});

test('DELETE acknowledgement awaits durable A2A redaction, rejects failures, and supports repair retries', async (t) => {
    const f = await runtimeFixture(t);
    const listener = f.runtime.services.a2a;
    await listener.publish({ id: 'fixture', workspacePath: f.workspacePath, name: 'Fixture' });
    const enabled = await listener.configure({ enabled: true, requireAuthentication: false });
    const rpc = async (method, params) =>
        await (
            await fetch(`${enabled.url}/api/a2a/fixture`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
            })
        ).json();
    const accepted = await rpc('message/send', {
        message: { ...message.message, parts: [{ kind: 'text', text: '[mock:text] Private result' }] },
    });
    const id = accepted.result.id;
    // Await the native run, then force service reconciliation through the public protocol.
    const sessions = await f.manager.allSessions();
    const sessionId = sessions[0].id;
    const live = await f.workspace.built.controller.getSession(sessionId);
    await live.abortSettled({ untilIdle: true });
    const completed = await rpc('tasks/get', { id });
    assert.equal(completed.result.status.state, 'completed');
    assert.ok(completed.result.artifacts.length > 0);
    const db = createClient({ url: pathToFileURL(join(f.directory, 'a2a.db')).href });
    t.after(() => db.close());
    await db.execute(
        "CREATE TRIGGER reject_redaction BEFORE UPDATE ON a2a_tasks BEGIN SELECT RAISE(ABORT, 'Fixture redaction failure'); END",
    );
    const deleteUrl = `${f.runtime.url}/htp/sessions/${sessionId}?workspace=${encodeURIComponent(f.workspacePath)}`;
    const remove = () => fetch(deleteUrl, { method: 'DELETE', headers: { authorization: 'Bearer boundary-fixture' } });
    const nativeDeletion = t.mock.method(f.manager, 'deleteSession');
    const failed = await remove();
    assert.equal(failed.status, 500, 'failed redaction must not acknowledge successful deletion');
    assert.equal(nativeDeletion.mock.callCount(), 0, 'redaction failure must precede native deletion');
    assert.equal((await rpc('tasks/get', { id })).error.code, -32603);
    await db.execute('DROP TRIGGER reject_redaction');
    const repaired = await remove();
    assert.equal(repaired.status, 200, 'retry must finish redaction before performing native deletion');
    assert.equal(nativeDeletion.mock.callCount(), 1);
    assert.deepEqual(await repaired.json(), { ok: true });
    const redacted = await rpc('tasks/get', { id });
    assert.equal(redacted.result.artifacts, undefined);
    const row = JSON.parse((await db.execute('SELECT value FROM a2a_tasks WHERE id = ?', [id])).rows[0].value);
    assert.equal(row.output, '');
    assert.equal(row.sessionId, null);
});
