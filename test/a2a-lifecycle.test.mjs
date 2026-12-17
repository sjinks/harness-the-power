import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createClient } from '@libsql/client';
import { A2aService } from '../dist/runtime/a2a.js';

const { Request } = globalThis;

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
        run: { isRunning: () => false },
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
        createSession: async () => ({ id: 'internal-session', workspacePath: dir }),
        sendMessage: async (_path, _id, _content, beforeSend) => beforeSend(session),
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
