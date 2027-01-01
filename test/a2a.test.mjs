import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createClient } from '@libsql/client';
import { A2aService } from '../dist/runtime/integrations/a2a/service.js';
import { metadataSchema } from '../dist/runtime/integrations/a2a/ledger.js';

const { Request } = globalThis;

const base = 'http://127.0.0.1:9234';
const workspacePath = '/trusted/fixture';

function message(messageId = 'message-1', text = 'Do the fixture task.') {
    return { message: { kind: 'message', messageId, role: 'user', parts: [{ kind: 'text', text }] } };
}

/**
 * Mock only the HtP session boundary, avoiding tools, provider calls and unrelated runtime startup.
 * Protocol handling, token hashing, persistence and event ordering run for real, including libsql on disk.
 */
async function fixture(t, { enabled = true, anonymous = false } = {}) {
    const dir = await mkdtemp(join(tmpdir(), 'htp-a2a-'));
    const db = createClient({ url: pathToFileURL(join(dir, 'a2a.db')).href });
    const sessions = new Map();
    const sends = [];
    const creates = [];
    const aborts = [];
    const logs = [];
    const workspace = {
        path: workspacePath,
        name: 'Private workspace',
        trusted: true,
        resourceId: 'fixture-resource',
        customizations: { agents: [{ id: 'agent:reviewer', name: 'Reviewer' }] },
        built: { modes: [{ id: 'agent:reviewer', metadata: { kind: 'custom-agent' } }] },
    };
    const f = {
        dir,
        db,
        workspace,
        sessions,
        sends,
        creates,
        aborts,
        logs,
        onCreate: async () => undefined,
        onRefresh: async () => undefined,
        beforeDispatch: () => undefined,
        createdMode: undefined,
        onSend: async () => undefined,
        onAbort: async () => undefined,
        busy: false,
        approval: false,
        suspension: false,
        find: true,
    };
    const workspaces = {
        find: (path) => (f.find && path === workspacePath ? workspace : undefined),
        refresh: async () => f.onRefresh(),
        createSession: async (request) => {
            creates.push(request);
            await f.onCreate();
            const id = randomUUID();
            const listeners = new Set();
            const session = {
                id,
                listeners,
                running: f.busy,
                approvalPending: f.approval,
                suspensionPending: f.suspension,
                snapshot: { version: 1, current: { id: 'run-1', state: 'running' }, stops: [] },
                thread: { getId: () => id },
                identity: { getResourceId: () => workspace.resourceId },
                mode: { get: () => f.createdMode ?? request.modeId ?? 'build' },
                run: { isRunning: () => session.running, getRunId: () => undefined },
                approval: { isArmed: () => session.approvalPending },
                suspensions: { hasPending: () => session.suspensionPending },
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

            sessions.set(id, session);

            return { id, workspacePath };
        },
        sendMessage: async (path, id, content, beforeSend, { steer = false, routeUserTurn } = {}) => {
            const session = sessions.get(id);
            f.beforeDispatch(session);
            session.dispatchGeneration = (session.dispatchGeneration ?? 0) + 1;
            const returned = beforeSend.beforeDispatch(session, session.dispatchGeneration);
            assert.equal(returned, undefined, 'final dispatch guard subscribes synchronously');
            assert.equal(session.listeners.size, 1, 'subscription exists before dispatch');
            sends.push({ path, id, content, steer, routeUserTurn });
            await f.onSend(session);
        },
        runStatus: async (_workspace, id) => sessions.get(id).snapshot,
        dispatchGeneration: (session) => session.dispatchGeneration,
        abortSessionIf: async (_workspace, id, ownsSession) => {
            if (!ownsSession(sessions.get(id))) {
                return false;
            }

            aborts.push(id);
            await f.onAbort(sessions.get(id));

            return true;
        },
    };

    f.workspaces = workspaces;
    f.service = await A2aService.create({ workspaces, dataDir: dir, log: { error: (entry) => logs.push(entry) } });
    t.after(async () => {
        try {
            await f.service.close();
        } finally {
            db.close();
            await rm(dir, { recursive: true, force: true });
        }
    });
    await f.service.publish({ id: 'agent', workspacePath, name: 'Public fixture' });
    f.caller = await f.service.issueCaller({ name: 'Caller', agentIds: ['agent'] });

    if (enabled) {
        await f.service.configure({ enabled: true, requireAuthentication: !anonymous });
    }

    f.request = (method, params, { token = f.caller.token, agent = 'agent', id = 1, headers = {} } = {}) => {
        return f.service.handle(
            new Request(`${base}/api/a2a/${agent}`, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    ...(token ? { authorization: `Bearer ${token}` } : {}),
                    ...headers,
                },
                body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
            }),
        );
    };

    f.rpc = async (method, params, options) => (await f.request(method, params, options)).json();
    f.card = async (token = f.caller.token, agent = 'agent') =>
        f.service.handle(
            new Request(`${base}/api/.well-known/${agent}/agent-card.json`, {
                headers: token ? { authorization: `Bearer ${token}` } : {},
            }),
        );
    f.rows = async () => (await db.execute('SELECT value FROM a2a_tasks')).rows.map((row) => JSON.parse(row.value));
    f.send = async (id, text, options) => f.rpc('message/send', message(id, text), options);

    return f;
}

test('publication capacity counts active entries across replacement, reactivation and restart', async (t) => {
    const f = await fixture(t);

    for (let index = 1; index < 64; index++) {
        await f.service.publish({ id: `agent-${index}`, workspacePath, name: 'Capacity fixture' });
    }

    const replacement = { id: 'replacement', workspacePath, name: 'Replacement' };
    await assert.rejects(f.service.publish(replacement), /publication capacity/u);
    await f.service.publish({ id: 'agent', workspacePath, name: 'Updated at capacity' });
    assert.equal(f.service.status().publications.find(({ id }) => id === 'agent').name, 'Updated at capacity');

    await f.service.unpublish('agent');
    await f.service.publish(replacement);
    await assert.rejects(
        f.service.publish({ id: 'agent', workspacePath, name: 'Reactivated' }),
        /publication capacity/u,
    );
    await f.service.unpublish('replacement');
    await f.service.publish({ id: 'agent', workspacePath, name: 'Reactivated' });

    const stored = JSON.parse((await f.db.execute('SELECT value FROM a2a_metadata')).rows[0].value);
    assert.equal(stored.publications.length, 65, 'inactive ID bindings remain durable');
    const overCapacity = structuredClone(stored);
    overCapacity.publications.find(({ id }) => id === 'replacement').active = true;
    assert.equal(metadataSchema.safeParse(overCapacity).success, false, 'storage also rejects 65 active entries');

    await f.service.close();
    f.service = await A2aService.create({ workspaces: f.workspaces, dataDir: f.dir });
    assert.equal(f.service.status().publications.length, 64);
    assert.equal((await f.card()).status, 200);
    assert.equal((await f.card(f.caller.token, 'replacement')).status, 404);
    await assert.rejects(f.service.publish(replacement), /publication capacity/u);
});

test('caller capacity counts non-revoked credentials across rotation and restart', async (t) => {
    const f = await fixture(t);
    const input = { name: 'Capacity caller', agentIds: ['agent'] };

    for (let index = 1; index < 256; index++) {
        await f.service.issueCaller(input);
    }

    await assert.rejects(f.service.issueCaller(input), /caller capacity/u);
    await f.service.revokeCaller(f.caller.id);
    await f.service.revokeCaller(f.caller.id);
    const replacement = await f.service.issueCaller(input);
    assert.equal((await f.card()).status, 401, 'rotated credential remains revoked');
    assert.equal((await f.card(replacement.token)).status, 200);
    await assert.rejects(f.service.issueCaller(input), /caller capacity/u);

    const stored = JSON.parse((await f.db.execute('SELECT value FROM a2a_metadata')).rows[0].value);
    assert.equal(stored.callers.length, 257, 'revoked caller metadata remains durable');
    const overCapacity = structuredClone(stored);
    overCapacity.callers.find(({ id }) => id === f.caller.id).revoked = false;
    assert.equal(metadataSchema.safeParse(overCapacity).success, false, 'storage also rejects 257 active callers');

    await f.service.close();
    f.service = await A2aService.create({ workspaces: f.workspaces, dataDir: f.dir });
    const callers = f.service.status().callers;
    assert.equal(callers.length, 257);
    assert.equal(callers.filter(({ revoked }) => !revoked).length, 256);
    assert.equal((await f.card()).status, 401);
    assert.equal((await f.card(replacement.token)).status, 200);
    await assert.rejects(f.service.issueCaller(input), /caller capacity/u);
});

function output(session, text) {
    session.emit({ type: 'message_start', message: { id: 'assistant', role: 'assistant' } });
    session.emit({ type: 'message_update', id: 'assistant', event: { type: 'text-delta', delta: text } });
}

function complete(session, text = 'Fixture finished.') {
    output(session, text);
    session.running = false;
    session.snapshot.current.state = 'complete';
    session.emit({ type: 'agent_end', reason: 'complete' });
}

test('A2A is disabled by default and exposes no protocol or management routes', async (t) => {
    const f = await fixture(t, { enabled: false });
    assert.equal(f.service.status().enabled, false);
    assert.equal((await f.card()).status, 404);
    assert.equal((await f.request('message/send', message())).status, 404);
    await f.service.configure({ enabled: true, requireAuthentication: true });

    for (const path of ['/api/a2a', '/api/settings', '/a2a/agent', '/api/a2a/agent/extra']) {
        assert.equal((await f.service.handle(new Request(`${base}${path}`))).status, 404);
    }

    assert.equal(f.creates.length, 0);
});

test('caller credentials are one-time, hashed on disk, revocable and never disclosed in cards/status/logs', async (t) => {
    const f = await fixture(t);
    assert.match(f.caller.token, /^htp_a2a_[\w-]{43}$/u);
    const stored = (await f.db.execute('SELECT value FROM a2a_metadata')).rows[0].value;
    assert.equal(stored.includes(f.caller.token), false);
    assert.match(JSON.parse(stored).callers[0].digest, /^[a-f0-9]{64}$/u);
    assert.equal((await f.card('')).status, 401);
    assert.equal((await f.card('invalid')).status, 401);
    const cardResponse = await f.card();
    assert.equal(cardResponse.status, 200);
    const card = await cardResponse.json();
    assert.equal(card.protocolVersion, '0.3.0');
    assert.equal(card.url, `${base}/api/a2a/agent`);
    assert.deepEqual(card.capabilities, { streaming: false, pushNotifications: false, stateTransitionHistory: false });
    assert.deepEqual(card.security, [{ bearer: [] }]);
    const metadata = JSON.stringify({ status: f.service.status(), card, logs: f.logs });
    assert.equal(metadata.includes(f.caller.token), false);
    assert.equal(metadata.includes('digest'), false);
    assert.equal(JSON.stringify(card).includes(workspacePath), false);
    await f.service.revokeCaller(f.caller.id);
    assert.equal((await f.card()).status, 401);
    await f.service.revokeCaller(f.caller.id);
    assert.equal(f.service.status().callers[0].revoked, true);
});

test('publication allowlists and caller ownership isolate discovery, deduplication, get and cancel', async (t) => {
    const f = await fixture(t);
    await f.service.publish({ id: 'other', workspacePath, name: 'Other publication' });
    assert.equal((await f.card(f.caller.token, 'other')).status, 404);
    const other = await f.service.issueCaller({ name: 'Other caller', agentIds: ['agent', 'other'] });
    const first = await f.send('shared');
    const second = await f.send('shared', undefined, { token: other.token });
    const third = await f.send('shared', undefined, { token: other.token, agent: 'other' });
    assert.notEqual(first.result.id, second.result.id);
    assert.notEqual(second.result.id, third.result.id);

    for (const method of ['tasks/get', 'tasks/cancel']) {
        const denied = await f.rpc(method, { id: first.result.id }, { token: other.token });
        const missing = await f.rpc(method, { id: 'nonexistent' }, { token: other.token });
        assert.deepEqual(denied.error, { code: -32001, message: 'Agent or task is inaccessible.' });
        assert.deepEqual(missing.error, denied.error);
    }

    assert.equal(f.aborts.length, 0);
});

test('anonymous mode discloses one fixed shared identity and never treats invalid tokens as anonymous', async (t) => {
    const f = await fixture(t, { anonymous: true });
    assert.equal(f.service.status().anonymousIdentity.shared, true);
    const first = await f.send('shared', undefined, { token: '' });
    const duplicate = await f.send('shared', undefined, { token: '' });
    assert.equal(first.result.id, duplicate.result.id);
    assert.equal((await f.rows())[0].callerId, 'anonymous');
    assert.equal((await f.rpc('tasks/get', { id: first.result.id }, { token: '' })).result.id, first.result.id);
    assert.equal((await f.request('tasks/get', { id: first.result.id }, { token: 'invalid' })).status, 401);
    await f.service.configure({ enabled: true, requireAuthentication: true });
    assert.equal((await f.request('tasks/get', { id: first.result.id }, { token: '' })).status, 401);
    assert.equal((await f.rpc('tasks/get', { id: first.result.id })).error.code, -32001);
});

test('only open named trusted workspaces can be published or execute, and IDs cannot be reassigned', async (t) => {
    const f = await fixture(t);
    await assert.rejects(f.service.publish({ id: 'quick', workspacePath: '', name: 'Quick' }), /Invalid/u);
    await assert.rejects(
        f.service.publish({ id: 'missing', workspacePath: '/missing', name: 'Missing' }),
        /open named trusted/u,
    );
    f.workspace.trusted = false;
    await assert.rejects(f.service.publish({ id: 'unsafe', workspacePath, name: 'Unsafe' }), /open named trusted/u);
    assert.equal((await f.card()).status, 404);
    assert.equal((await f.send()).error.code, -32003);
    f.workspace.trusted = true;
    await f.service.unpublish('agent');
    assert.equal((await f.card()).status, 404);
    await f.service.publish({ id: 'agent', workspacePath, name: 'Again' });
    const secondWorkspace = { ...f.workspace, path: '/different', name: 'Second trusted workspace' };
    const originalFind = f.workspaces.find;
    f.workspaces.find = (path) => (path === secondWorkspace.path ? secondWorkspace : originalFind(path));
    await f.service.publish({ id: 'second', workspacePath: secondWorkspace.path, name: 'Second' });
    await assert.rejects(f.service.publish({ id: 'agent', workspacePath: '/different', name: 'Moved' }), {
        message: 'A publication ID cannot be reassigned to a different workspace.',
        status: 400,
    });
    assert.equal(f.creates.length, 0);
});

test('reservation and session association commit before dispatch; synchronous completion is retained', async (t) => {
    const f = await fixture(t);

    f.onCreate = async () => {
        const [row] = await f.rows();
        assert.equal(row.state, 'submitted');
        assert.equal(row.sessionId, null);
        assert.equal(row.callerId, f.caller.id);
    };

    f.onSend = async (session) => {
        const [row] = await f.rows();
        assert.equal(row.sessionId, session.id);
        assert.equal(row.workspacePath, workspacePath);
        complete(session, 'Independent expected result.');
    };

    const response = await f.send();
    assert.equal(response.result.kind, 'task');
    assert.equal(response.result.status.state, 'completed');
    assert.deepEqual(response.result.artifacts[0].parts, [{ kind: 'text', text: 'Independent expected result.' }]);
    assert.deepEqual(f.creates, [{ workspacePath }], 'remote caller cannot override local permissions');
    assert.equal(f.sends[0].steer, false);
    assert.equal(f.sends[0].routeUserTurn, true);
    assert.equal(JSON.stringify(response).includes(f.sends[0].id), false, 'no internal session ID disclosed');
    assert.equal(f.sessions.get(f.sends[0].id).listeners.size, 0);
});

test('concurrent retries use caller+agent+messageId, not RPC request IDs, and reject changed canonical text', async (t) => {
    const f = await fixture(t);
    const responses = await Promise.all(Array.from({ length: 8 }, (_, id) => f.send('same', 'hello', { id })));
    assert.equal(new Set(responses.map((response) => response.result.id)).size, 1);
    assert.equal(f.sends.length, 1);
    assert.equal((await f.send('same', 'different')).error.code, -32009);
    const split = message('same', 'hel');
    split.message.parts.push({ kind: 'text', text: 'lo' });
    assert.equal((await f.rpc('message/send', split)).result.id, responses[0].result.id);
    const independent = await f.send('different-message-id', 'hello', { id: 0 });
    assert.notEqual(independent.result.id, responses[0].result.id);
    assert.equal(f.sends.length, 2);
});

for (const blocked of ['busy', 'approval', 'suspension']) {
    test(`a startup hook's ${blocked} session is rejected without dispatch or retry`, async (t) => {
        const f = await fixture(t);
        f[blocked] = true;
        assert.equal((await f.send()).error.code, -32003);
        const original = await f.send();
        assert.equal(original.result.status.state, 'failed');
        assert.match(original.result.status.message.parts[0].text, /not be retried automatically/u);
        assert.equal(f.creates.length, 1);
        assert.equal(f.sends.length, 0);
        assert.equal((await f.rows())[0].sessionId, [...f.sessions.keys()][0]);
    });
}

test('immediate approval/suspension remains input-required until local resolution and confirmed completion', async (t) => {
    const f = await fixture(t);

    f.onSend = async (session) => {
        session.approvalPending = true;
        session.emit({ type: 'tool_approval_required', toolCallId: 'tool', toolName: 'edit', args: {} });
    };

    const accepted = await f.send();
    assert.equal(accepted.result.status.state, 'input-required');
    assert.equal(accepted.result.artifacts, undefined);
    const session = f.sessions.get(f.sends[0].id);
    session.approvalPending = false;
    session.suspensionPending = true;
    session.snapshot.current.state = 'suspended';
    session.emit({ type: 'agent_end', reason: 'suspended' });
    assert.equal((await f.rpc('tasks/get', { id: accepted.result.id })).result.status.state, 'input-required');
    session.suspensionPending = false;
    session.snapshot.current.state = 'running';
    session.emit({ type: 'agent_start' });
    assert.equal((await f.rpc('tasks/get', { id: accepted.result.id })).result.status.state, 'working');
    complete(session, 'Approved locally.');
    assert.equal((await f.rpc('tasks/get', { id: accepted.result.id })).result.status.state, 'completed');
});

test('retryable errors do not prematurely terminate work and only final assistant text becomes an artifact', async (t) => {
    const f = await fixture(t);
    const accepted = await f.send();
    const session = f.sessions.get(f.sends[0].id);
    session.emit({ type: 'error', error: new Error('retryable provider failure'), retryable: true });
    assert.equal((await f.rpc('tasks/get', { id: accepted.result.id })).result.status.state, 'working');
    output(session, 'Intermediate assistant text.');
    session.emit({ type: 'message_update', id: 'unrelated', event: { type: 'text-delta', delta: 'must not leak' } });
    complete(session, 'Final answer only.');
    const saved = (await f.rpc('tasks/get', { id: accepted.result.id })).result;
    assert.equal(saved.artifacts[0].parts[0].text, 'Final answer only.');
    session.emit({ type: 'agent_end', reason: 'error' });
    assert.equal((await f.rpc('tasks/get', { id: accepted.result.id })).result.status.state, 'completed');
});

test('durable runStatus, not an apparently successful native end, determines completion', async (t) => {
    const f = await fixture(t);
    const accepted = await f.send();
    const session = f.sessions.get(f.sends[0].id);
    output(session, 'Not a confirmed result.');
    session.snapshot = {
        version: 1,
        current: { id: 'run-1', state: 'stopped' },
        stops: [{ id: 'run-1', kind: 'interrupted' }],
    };
    session.emit({ type: 'agent_end', reason: 'complete' });
    const saved = (await f.rpc('tasks/get', { id: accepted.result.id })).result;
    assert.equal(saved.status.state, 'failed');
    assert.match(saved.status.message.parts[0].text, /interrupted/u);
    assert.equal(saved.artifacts, undefined);
});

test('cancel calls HtP abort, is idempotent, and does not replace completion arriving during abort', async (t) => {
    const f = await fixture(t);
    const first = await f.send('cancel');
    const canceled = await f.rpc('tasks/cancel', { id: first.result.id });
    assert.equal(canceled.result.status.state, 'canceled');
    await f.rpc('tasks/cancel', { id: first.result.id });
    assert.equal(f.aborts.length, 1);
    const second = await f.send('late');
    f.onAbort = async (session) => complete(session, 'Completed before cancellation settled.');
    const late = await f.rpc('tasks/cancel', { id: second.result.id });
    assert.equal(late.result.status.state, 'completed');
    assert.equal(late.result.artifacts[0].parts[0].text, 'Completed before cancellation settled.');
    assert.equal(f.aborts.length, 2);
});

test('abort failure is not acknowledged and workspace disappearance does not silently cancel', async (t) => {
    const f = await fixture(t);
    const accepted = await f.send();

    f.onAbort = async () => {
        throw new Error('private failure details');
    };

    assert.equal((await f.rpc('tasks/cancel', { id: accepted.result.id })).error.code, -32003);
    assert.equal((await f.rpc('tasks/get', { id: accepted.result.id })).result.status.state, 'working');
    f.find = false;
    assert.equal((await f.rpc('tasks/cancel', { id: accepted.result.id })).error.code, -32003);
    assert.equal(f.aborts.length, 1);
    assert.equal((await f.rpc('tasks/get', { id: accepted.result.id })).result.id, accepted.result.id);
});

test('failed session creation is reserved durably and never repeated by an identical send', async (t) => {
    const f = await fixture(t);

    f.onCreate = async () => {
        throw new Error('uncertain hook failure');
    };

    assert.equal((await f.send()).error.code, -32003);
    assert.equal((await f.send()).result.status.state, 'failed');
    assert.equal(f.creates.length, 1);
    assert.equal(f.sends.length, 0);
});

test('association persistence failure prevents send and fails closed without replay', async (t) => {
    const f = await fixture(t);
    await f.db.execute(`CREATE TRIGGER reject_association BEFORE UPDATE ON a2a_tasks
        WHEN json_extract(NEW.value, '$.sessionId') IS NOT NULL BEGIN SELECT RAISE(ABORT, 'fixture'); END`);
    assert.equal((await f.send()).error.code, -32603);
    assert.equal(f.sends.length, 0);
    assert.equal(f.creates.length, 1);
    assert.equal(f.service.status().status, 'error');
    await f.db.execute('DROP TRIGGER reject_association');
});

test('failed reservation creates no session, while failed revocation is never acknowledged', async (t) => {
    const f = await fixture(t);
    await f.db.execute(
        "CREATE TRIGGER reject_reservation BEFORE INSERT ON a2a_tasks BEGIN SELECT RAISE(ABORT, 'fixture'); END",
    );
    assert.equal((await f.send()).error.code, -32603);
    assert.equal(f.creates.length, 0);
    await f.db.execute(
        "CREATE TRIGGER reject_metadata BEFORE UPDATE ON a2a_metadata BEGIN SELECT RAISE(ABORT, 'fixture'); END",
    );
    await assert.rejects(f.service.revokeCaller(f.caller.id));
    assert.equal(f.service.status().callers[0].revoked, false);
    assert.equal(JSON.stringify(f.logs).includes('fixture'), false);
});

test('restart preserves tokens, ownership, deduplication and final output while interrupting uncertain work', async (t) => {
    const f = await fixture(t);
    f.onSend = async (session) => complete(session, 'Durable result.');
    const done = await f.send('done');
    f.onSend = async () => undefined;
    const unfinished = await f.send('unfinished');
    await f.service.close();
    // Emulate the row left by a hard crash, independently of graceful-close recovery.
    const [row] = (await f.rows()).filter((task) => task.id === unfinished.result.id);
    row.state = 'working';
    await f.db.execute({
        sql: 'UPDATE a2a_tasks SET state = ?, value = ? WHERE id = ?',
        args: ['working', JSON.stringify(row), row.id],
    });
    f.service = await A2aService.create({ workspaces: f.workspaces, dataDir: f.dir });
    assert.equal((await f.card()).status, 200);
    const recovered = await f.send('unfinished');
    assert.equal(recovered.result.id, unfinished.result.id);
    assert.equal(recovered.result.status.state, 'failed');
    assert.match(recovered.result.status.message.parts[0].text, /interrupted.*not replayed/u);
    const completed = await f.send('done');
    assert.equal(completed.result.id, done.result.id);
    assert.equal(completed.result.artifacts[0].parts[0].text, 'Durable result.');
    assert.equal(f.creates.length, 2);
    assert.equal(f.sends.length, 2);
    const other = await f.service.issueCaller({ name: 'Another', agentIds: ['agent'] });
    assert.equal((await f.rpc('tasks/get', { id: done.result.id }, { token: other.token })).error.code, -32001);
});

test('teardown unsubscribes and leaves interrupted tasks, and corrupted metadata never defaults open', async (t) => {
    const f = await fixture(t);
    const accepted = await f.send();
    const session = f.sessions.get(f.sends[0].id);
    await f.service.close();
    await f.service.close();
    assert.equal(session.listeners.size, 0);
    assert.equal((await f.card()).status, 404);
    const row = (await f.rows()).find((task) => task.id === accepted.result.id);
    assert.equal(row.state, 'failed');
    await f.db.execute("UPDATE a2a_metadata SET value = '{}' WHERE id = 1");
    await assert.rejects(A2aService.create({ workspaces: f.workspaces, dataDir: f.dir }));
});

test('strict text-only params reject session/context selection, remote approval methods and malformed envelopes', async (t) => {
    const f = await fixture(t);
    const invalid = [
        { ...message(), contextId: 'caller-context' },
        { message: { ...message().message, taskId: 'caller-task' } },
        { message: { ...message().message, role: 'agent' } },
        { message: { ...message().message, parts: [{ kind: 'data', data: {} }] } },
        { message: { ...message().message, parts: [{ kind: 'file', file: { uri: 'file:///private' } }] } },
        { message: { ...message().message, messageId: '' } },
        message('empty', '   '),
    ];

    for (const params of invalid) {
        assert.equal((await f.rpc('message/send', params)).error.code, -32602);
    }

    for (const method of ['message/stream', 'tasks/resubscribe', 'tools/approve', 'tasks/pushNotificationConfig/set']) {
        assert.equal((await f.rpc(method, {})).error.code, -32601);
    }

    const malformed = await f.service.handle(
        new Request(`${base}/api/a2a/agent`, {
            method: 'POST',
            headers: { authorization: `Bearer ${f.caller.token}`, 'content-type': 'application/json' },
            body: '{',
        }),
    );

    assert.equal((await malformed.json()).error.code, -32700);
    assert.equal(f.creates.length, 0);
});

test('loopback origin enforcement rejects remote hosts and browser cross-origin access without trusting forwarding headers', async (t) => {
    const f = await fixture(t, { anonymous: true });
    assert.equal(
        (await f.service.handle(new Request('http://remote.example/api/.well-known/agent/agent-card.json'))).status,
        403,
    );
    assert.equal(
        (await f.request('message/send', message(), { token: '', headers: { origin: 'https://evil.example' } })).status,
        403,
    );
    const forwarded = await f.service.handle(
        new Request(`${base}/api/.well-known/agent/agent-card.json`, {
            headers: { 'x-forwarded-host': 'remote.example', 'x-forwarded-proto': 'https' },
        }),
    );

    assert.equal((await forwarded.json()).url, `${base}/api/a2a/agent`);
    assert.equal(f.creates.length, 0);
});

test('documented input/output and active-task bounds are enforced, but existing deduplication still works at capacity', async (t) => {
    const f = await fixture(t);
    assert.equal((await f.send('a'.repeat(129))).error.code, -32602);
    assert.equal((await f.send('too-long', 'x'.repeat(32769))).error.code, -32602);
    const parts = message('parts');
    parts.message.parts = Array.from({ length: 33 }, () => ({ kind: 'text', text: 'x' }));
    assert.equal((await f.rpc('message/send', parts)).error.code, -32602);
    const accepted = await f.send('a'.repeat(128), 'x'.repeat(32768));
    assert.equal(accepted.result.status.state, 'working');

    for (let index = 1; index < 16; index++) {
        assert.equal((await f.send(`capacity-${index}`)).result.status.state, 'working');
    }

    assert.equal((await f.send('capacity-exceeded')).error.code, -32003);
    assert.equal((await f.send('capacity-1')).result.status.state, 'working');
    const session = f.sessions.get(f.sends[0].id);
    complete(session, 'r'.repeat(262145));
    const saved = (await f.rpc('tasks/get', { id: accepted.result.id })).result;
    assert.equal(saved.artifacts[0].parts[0].text.length, 262144);
    assert.match(saved.status.message.parts[0].text, /truncated/u);
    const oversized = await f.request('message/send', message('body', 'x'.repeat(65536)));
    assert.equal((await oversized.json()).error.code, -32600);
    assert.equal(f.creates.length, 16);
});

test('token material is absent from raw database bytes as well as returned metadata', async (t) => {
    const f = await fixture(t);
    await f.service.close();
    const bytes = await readFile(join(f.dir, 'a2a.db'));
    assert.equal(bytes.includes(Buffer.from(f.caller.token)), false);
});

// The session boundary mock isolates routing decisions from providers/tools. Expected IDs and payloads are
// literal contract values, not derived from implementation output; persistence and protocol remain real.
test('publication binding persists an exact configured agent and dispatches its mode without overriding model or permissions', async (t) => {
    const f = await fixture(t);
    await f.service.publish({ id: 'agent', workspacePath, name: 'Reviewer', internalAgentId: 'agent:reviewer' });
    assert.equal(f.service.status().publications[0].internalAgentId, 'agent:reviewer');
    assert.equal(f.service.status().publications[0].available, true);
    await f.service.close();
    f.service = await A2aService.create({ workspaces: f.workspaces, dataDir: f.dir });
    assert.equal(f.service.status().publications[0].internalAgentId, 'agent:reviewer');
    const sent = await f.send('bound');
    assert.equal(sent.result.status.state, 'working');
    assert.deepEqual(f.creates, [{ workspacePath, modeId: 'agent:reviewer' }]);
    assert.equal(f.sends.length, 1);
    assert.equal(f.sends[0].routeUserTurn, true);
    assert.equal(f.sends[0].steer, false);
});

test('legacy persisted publication omission retains default session behavior', async (t) => {
    const f = await fixture(t);
    const stored = JSON.parse((await f.db.execute('SELECT value FROM a2a_metadata WHERE id = 1')).rows[0].value);
    assert.equal(Object.hasOwn(stored.publications[0], 'internalAgentId'), false);
    await f.service.close();
    f.service = await A2aService.create({ workspaces: f.workspaces, dataDir: f.dir });
    assert.equal(Object.hasOwn(f.service.status().publications[0], 'internalAgentId'), false);
    assert.equal((await f.send('legacy-default')).result.status.state, 'working');
    assert.deepEqual(f.creates, [{ workspacePath }]);
});

test('invalid and unavailable agent bindings are rejected before publication or session creation', async (t) => {
    const f = await fixture(t);

    for (const internalAgentId of ['', null, 42, 'x'.repeat(257)]) {
        await assert.rejects(f.service.publish({ id: 'agent', workspacePath, name: 'Invalid', internalAgentId }), {
            status: 400,
        });
    }

    for (const internalAgentId of ['missing', 'build', 'agent:deleted']) {
        await assert.rejects(f.service.publish({ id: 'agent', workspacePath, name: 'Unavailable', internalAgentId }), {
            status: 404,
        });
    }

    for (const patch of [{ disabledByUser: true }, { error: 'Invalid agent definition' }]) {
        Object.assign(f.workspace.customizations.agents[0], patch);
        await assert.rejects(
            f.service.publish({ id: 'agent', workspacePath, name: 'Unavailable', internalAgentId: 'agent:reviewer' }),
            { status: 404 },
        );
        delete f.workspace.customizations.agents[0].disabledByUser;
        delete f.workspace.customizations.agents[0].error;
    }

    assert.equal(f.creates.length, 0);
    assert.equal(f.sends.length, 0);
    assert.equal(Object.hasOwn(f.service.status().publications[0], 'internalAgentId'), false);
});

test('deleted, disabled, invalid or unbuilt bound agents fail closed without dispatch', async (t) => {
    for (const state of ['deleted', 'disabled', 'invalid', 'unbuilt', 'wrong-mode']) {
        await t.test(state, async (t) => {
            const f = await fixture(t);
            await f.service.publish({
                id: 'agent',
                workspacePath,
                name: 'Reviewer',
                internalAgentId: 'agent:reviewer',
            });

            if (state === 'deleted') {
                f.workspace.customizations.agents = [];
            } else if (state === 'disabled') {
                f.workspace.customizations.agents[0].disabledByUser = true;
            } else if (state === 'invalid') {
                f.workspace.customizations.agents[0].error = 'Invalid definition';
            } else if (state === 'unbuilt') {
                f.workspace.built.modes = [];
            } else {
                f.workspace.built.modes[0].metadata.kind = 'builtin';
            }

            assert.equal(f.service.status().publications[0].available, false);
            assert.equal((await f.card()).status, 404);
            assert.equal((await f.send(`unavailable-${state}`)).error.code, -32003);
            assert.equal(f.creates.length, 0);
            assert.equal(f.sends.length, 0);
            assert.deepEqual(await f.rows(), []);
        });
    }
});

test('refresh detects deletion before creation and refresh failures never dispatch', async (t) => {
    const f = await fixture(t);
    await f.service.publish({ id: 'agent', workspacePath, name: 'Reviewer', internalAgentId: 'agent:reviewer' });

    f.onRefresh = async () => {
        f.workspace.customizations.agents = [];
    };

    assert.equal((await f.send('deleted-on-refresh')).error.code, -32003);

    f.onRefresh = async () => {
        throw new Error('Refresh unavailable');
    };

    assert.equal((await f.send('failed-refresh')).error.code, -32603);
    assert.equal(f.creates.length, 0);
    assert.equal(f.sends.length, 0);
});

test('agent deletion during creation and live fallback modes cannot dispatch, and retries do not replay', async (t) => {
    for (const state of ['deleted-during-creation', 'fallback-mode', 'deleted-at-dispatch']) {
        await t.test(state, async (t) => {
            const f = await fixture(t);
            await f.service.publish({
                id: 'agent',
                workspacePath,
                name: 'Reviewer',
                internalAgentId: 'agent:reviewer',
            });

            if (state === 'deleted-during-creation') {
                f.onCreate = async () => {
                    f.workspace.customizations.agents = [];
                };
            } else if (state === 'fallback-mode') {
                f.createdMode = 'ask';
            } else {
                f.beforeDispatch = () => {
                    f.workspace.customizations.agents = [];
                };
            }

            assert.equal((await f.send('raced')).error.code, -32003);
            const retry = await f.send('raced');
            assert.equal(retry.result.status.state, 'failed');
            assert.equal(f.creates.length, 1);
            assert.equal(f.sends.length, 0);
        });
    }
});

test('agent deletion and rebinding preserve original task deduplication, access and cancellation', async (t) => {
    const f = await fixture(t);
    await f.service.publish({ id: 'agent', workspacePath, name: 'Reviewer', internalAgentId: 'agent:reviewer' });
    const original = (await f.send('original')).result;
    f.workspace.customizations.agents = [];
    assert.equal((await f.send('original')).result.id, original.id);
    assert.equal((await f.send('original', 'Different text')).error.code, -32009);
    assert.equal((await f.rpc('tasks/get', { id: original.id })).result.id, original.id);
    const canceled = (await f.rpc('tasks/cancel', { id: original.id })).result;
    assert.equal(canceled.status.state, 'canceled');
    assert.equal(f.aborts.length, 1);
    await f.service.publish({ id: 'agent', workspacePath, name: 'Default again' });
    assert.equal((await f.send('original')).result.id, original.id);
    assert.equal((await f.send('new-default')).result.status.state, 'working');
    assert.deepEqual(f.creates, [{ workspacePath, modeId: 'agent:reviewer' }, { workspacePath }]);
});
