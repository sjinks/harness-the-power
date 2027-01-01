import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { MergeryClient, MergeryError } from '../dist/electron/integrations/mergery/client.js';
import { runMergerySession } from '../dist/runtime/integrations/mergery/session.js';
import { MergerySessionState } from '../dist/runtime/integrations/mergery/session-state.js';
import { MERGERY_SCRATCH_WORKSPACE } from '../dist/shared/mergery.js';
import { observe, startRuntime } from './helpers/runtime.mjs';

const reader = { id: 'member-a', name: 'Reader' };
const agent = { id: 'agent-a', name: 'Fixture agent', owner: reader.id };
const preferences = { modeId: 'ask', modelId: '', autoApprove: true };

async function eventually(read, predicate) {
    const deadline = performance.now() + 5000;

    do {
        const current = await read();
        if (predicate(current)) return current;
        await delay(10);
    } while (performance.now() < deadline);

    assert.fail('Expected Mergery state did not arrive');
}

async function fixture(t, { reply = async () => 'Fixture answer', ready = () => true } = {}) {
    const dir = await mkdtemp(join(tmpdir(), 'htp-mergery-test-'));
    const file = join(dir, 'pairings.enc');
    // Fake protected storage and the hosted transport. The connector still reads and writes real files.
    const storage = {
        isAvailable: async () => true,
        encrypt: async (value) => Buffer.from(value),
        decrypt: async (value) => ({ result: value.toString(), shouldReEncrypt: false }),
    };
    const remote = {
        members: [reader, agent],
        post: { id: randomUUID(), author: reader.id, text: 'Review fixture', mentions: [agent.id] },
        submissions: [],
        phases: [],
        roomReads: 0,
        send: () => globalThis.Response.json({ message: 'published' }),
    };

    t.mock.method(globalThis, 'fetch', async (_url, init) => {
        const action = JSON.parse(init.body);

        switch (action.op) {
            case 'hello':
                return (
                    (await remote.hello?.(init.headers['X-Mergery-Key'])) ??
                    globalThis.Response.json({
                        actor: remote.actors?.[init.headers['X-Mergery-Key']] ?? agent.id,
                        members: remote.members,
                    })
                );
            case 'room':
                remote.roomReads++;

                return globalThis.Response.json({
                    members: remote.members,
                    chat: remote.post ? [remote.post] : [],
                    ...remote.room,
                });
            case 'progress':
                remote.phases.push(action.phase);

                return globalThis.Response.json({});
            case 'chat':
            case 'respond':
                remote.submissions.push(action);

                return remote.send();
            default:
                assert.fail('Unexpected fixture operation ' + action.op);
        }
    });
    const clients = [];
    const makeClient = () => {
        const client = new MergeryClient(file, storage, reply, ready, undefined, 10);
        clients.push(client);

        return client;
    };

    t.after(async () => {
        clients.forEach((client) => client.close());
        await rm(dir, { recursive: true, force: true });
    });
    const login = { type: 'connect', key: 'synthetic', space: '', username: '', password: '' };
    const client = makeClient();
    const id = (await client.handle(login)).pairings[0].id;

    return {
        client,
        id,
        remote,
        file,
        storage,
        makeClient,
        login,
        configure: (settings = preferences) => client.handle({ type: 'configure', id, preferences: settings }),
        enable: () => client.handle({ type: 'enable', id }),
        read: async () => (await client.handle({ type: 'status' })).pairings[0],
    };
}

for (const origin of ['delegated', 'recovered']) {
    test('Mergery auto-approval leaves ' + origin + ' requests for review', async (t) => {
        let runs = 0;
        const f = await fixture(t, {
            reply: async () => {
                runs++;

                return 'unexpected';
            },
        });

        if (origin === 'delegated') f.remote.post.viaA2A = true;
        else f.remote.post.progress = { [agent.id]: { phase: 'working' } };
        await f.configure();
        await f.enable();
        const { job } = await eventually(f.read, (pairing) => pairing.job?.stage === 'review');
        assert.equal(job.id, f.remote.post.id);
        assert.equal(runs, 0);
    });
}

test('Mergery transitions through approval, restores a draft, checks the audience, and retries the same publication', async (t) => {
    let resume;
    const gate = new Promise((resolve) => {
        resume = resolve;
    });

    t.after(() => resume());
    const f = await fixture(t, {
        reply: async (_input, _signal, _preferences, emit) => {
            emit({ type: 'session', id: 'fixture-session' });
            emit({ type: 'input' });
            await gate;
            emit({ type: 'working' });

            return 'Draft from fixture';
        },
    });

    await f.configure({ ...preferences, autoApprove: false });
    await f.enable();
    await eventually(f.read, (value) => value.job?.stage === 'review');
    const requestId = f.remote.post.id;
    const { job } = (await f.client.handle({ type: 'run', id: f.id, requestId })).pairings[0];
    assert.equal(job.stage, 'working');
    await eventually(f.read, (value) => value.job?.stage === 'input');
    await assert.rejects(f.configure(), /running assignment/);
    resume();
    await eventually(f.read, (value) => value.job?.stage === 'sharing');
    await f.client.handle({ type: 'pause', id: f.id });
    f.client.close();
    const restored = f.makeClient();
    await restored.restore();
    const current = (await restored.handle({ type: 'status' })).pairings[0];
    assert.equal(current.job.sessionId, 'fixture-session');
    assert.equal(current.job.draft, 'Draft from fixture');
    await restored.handle({ type: 'enable', id: f.id });
    const send = () => restored.handle({ type: 'publish', id: f.id, requestId });
    f.remote.members = [reader, agent, { id: 'new-reader', name: 'New reader' }];
    await assert.rejects(send(), /audience changed/);
    assert.deepEqual(f.remote.submissions, []);
    f.remote.members = [reader, agent];
    f.remote.send = () =>
        f.remote.submissions.length === 1
            ? globalThis.Response.json({}, { status: 502 })
            : globalThis.Response.json({ message: 'published' });
    await send();
    assert.equal(f.remote.submissions.length, 2);
    assert.deepEqual(f.remote.submissions[0], f.remote.submissions[1]);
    assert.equal(f.remote.submissions[0].request, requestId);
    assert.equal(f.remote.submissions[0].text, 'Draft from fixture');
    assert.ok(f.remote.phases.includes('approval'));
    assert.ok(f.remote.phases.includes('working'));
});

test('Mergery clears runtime-unavailable status once a pending request can poll again', async (t) => {
    let ready = true;
    const f = await fixture(t, { ready: () => ready });
    await f.enable();
    await eventually(f.read, (value) => value.job?.stage === 'review');
    ready = false;
    await eventually(f.read, (value) => value.state === 'error');
    ready = true;
    const recovered = await eventually(f.read, (value) => value.state === 'listening' && !value.detail);
    assert.equal(recovered.job.stage, 'review');
});

test('a failed Mergery run keeps its reason through successful room polls', async (t) => {
    const reason = 'Trust the selected workspace before running Mergery assignments.';
    const f = await fixture(t, {
        reply: async () => {
            throw new MergeryError(reason);
        },
    });

    await f.enable();
    await eventually(f.read, ({ job }) => job?.stage === 'review');
    await f.client.handle({ type: 'run', id: f.id, requestId: f.remote.post.id });
    await eventually(f.read, ({ detail }) => detail === reason);
    const reads = f.remote.roomReads;
    await eventually(
        async () => f.remote.roomReads,
        (count) => count > reads,
    );
    const status = await f.read();
    assert.equal(status.job.stage, 'review');
    assert.equal(status.state, 'listening');
    assert.equal(status.detail, reason);
    assert.deepEqual(f.remote.phases.slice(-2), ['working', 'approval']);
});

test('failed Mergery writes leave the current pairing polling and its approval pending', async (t) => {
    let runs = 0;
    const f = await fixture(t, {
        reply: async () => {
            runs++;

            return 'Response';
        },
    });

    await f.enable();
    await eventually(f.read, ({ job }) => job?.stage === 'review');
    f.storage.isAvailable = async () => false;
    const run = { type: 'run', id: f.id, requestId: f.remote.post.id };

    for (const action of [{ ...f.login, id: f.id, key: 'replacement' }, run]) {
        await assert.rejects(f.client.handle(action), /credential storage is unavailable/);
        const reads = f.remote.roomReads;
        await eventually(
            async () => f.remote.roomReads,
            (count) => count > reads,
        );
        assert.equal((await f.read()).job.stage, 'review');
        assert.equal(runs, 0);
    }

    f.storage.isAvailable = async () => true;
    await f.client.handle(run);
    await eventually(f.read, ({ job }) => job?.stage === 'sharing');
    assert.equal(runs, 1);
});

for (const type of ['publish', 'skip']) {
    test('Mergery ' + type + ' waits for secure storage before changing the remote request', async (t) => {
        const f = await fixture(t);
        await f.enable();
        await eventually(f.read, ({ job }) => job?.stage === 'review');
        const requestId = f.remote.post.id;

        if (type === 'publish') {
            await f.client.handle({ type: 'prepare-reply', id: f.id, requestId, text: 'Reply fixture' });
        }

        f.storage.isAvailable = async () => false;
        const action = { type, id: f.id, requestId };
        await assert.rejects(f.client.handle(action), /credential storage is unavailable/);
        assert.equal((await f.read()).job.id, requestId);
        assert.deepEqual(f.remote.submissions, []);
        assert.equal(f.remote.phases.includes('closed'), false);
        f.storage.isAvailable = async () => true;
        await f.client.handle(action);
        assert.equal((await f.read()).job, undefined);
        assert.equal(f.remote.submissions.length, type === 'publish' ? 1 : 0);
        assert.equal(f.remote.phases.includes('closed'), type === 'skip');
    });
}

test('a confirmed Mergery publication retries only its local checkpoint', async (t) => {
    const f = await fixture(t);
    await f.enable();
    await eventually(f.read, ({ job }) => job?.stage === 'review');
    const requestId = f.remote.post.id;
    await f.client.handle({ type: 'prepare-reply', id: f.id, requestId, text: 'Reply fixture' });

    f.remote.send = () => {
        f.storage.isAvailable = async () => false;

        return globalThis.Response.json({ message: 'published' });
    };

    await f.client.handle({ type: 'publish', id: f.id, requestId });
    assert.equal((await f.read()).job, undefined);
    assert.match((await f.read()).detail, /Request completed/);
    assert.equal((await f.read()).state, 'saving');
    f.storage.isAvailable = async () => true;
    await eventually(f.read, ({ detail, state }) => detail === undefined && state === 'listening');
    assert.equal(f.remote.submissions.length, 1);
    f.client.close();
    const restored = f.makeClient();
    await restored.restore();
    const [{ job }] = (await restored.handle({ type: 'status' })).pairings;
    assert.equal(job, undefined);
});

test('pausing Mergery saves a completed publication when storage returns', async (t) => {
    const f = await fixture(t);
    await f.enable();
    await eventually(f.read, ({ job }) => job?.stage === 'review');
    const requestId = f.remote.post.id;
    await f.client.handle({ type: 'prepare-reply', id: f.id, requestId, text: 'Reply fixture' });

    f.remote.send = () => {
        f.storage.isAvailable = async () => false;

        return globalThis.Response.json({ message: 'published' });
    };

    await f.client.handle({ type: 'publish', id: f.id, requestId });
    assert.equal((await f.read()).state, 'saving');
    f.storage.isAvailable = async () => true;
    await f.client.handle({ type: 'pause', id: f.id });
    f.client.close();
    const restored = f.makeClient();
    await restored.restore();
    const [status] = (await restored.handle({ type: 'status' })).pairings;
    assert.equal(status.state, 'paused');
    assert.equal(status.job, undefined);
    assert.equal(f.remote.submissions.length, 1);
});

test('Mergery refreshes only selected pairings after reviewing the current readers', async (t) => {
    const f = await fixture(t);
    const secondAgent = { ...agent, id: 'agent-b', name: 'Second agent' };
    f.remote.members.push(secondAgent);
    f.remote.actors = { 'second-key': secondAgent.id };
    const secondId = (await f.client.handle({ ...f.login, key: 'second-key' })).pairings[1].id;
    await f.enable();
    await eventually(f.read, ({ job }) => job?.stage === 'review');
    const requestId = f.remote.post.id;
    await f.client.handle({ type: 'prepare-reply', id: f.id, requestId, text: 'Keep this draft' });
    const newReader = { id: 'new-reader', name: 'New reader' };
    // A different account can use the same display name. The preview still exposes its stable ID.
    newReader.name = reader.name;
    f.remote.members.push(newReader);
    const check = () => f.client.handle({ type: 'review-audiences' });
    const confirm = ({ token }) => f.client.handle({ type: 'confirm-audiences', token, ids: [f.id] });
    const preview = await check();
    assert.deepEqual(
        preview.audienceReview.changes.map(({ id, after }) => ({ id, after })),
        [
            { id: f.id, after: [reader, newReader] },
            { id: secondId, after: [reader, newReader] },
        ],
    );
    assert.deepEqual((await f.read()).readers, ['Reader']);
    f.remote.members.push({ id: 'later-reader', name: 'Later reader' });
    await assert.rejects(confirm(preview.audienceReview), /readers changed again/);
    assert.deepEqual((await f.read()).readers, ['Reader']);
    const updated = await confirm((await check()).audienceReview);
    assert.deepEqual(
        updated.pairings.map(({ readers }) => readers),
        [['Reader', 'Reader', 'Later reader'], ['Reader']],
    );
    assert.deepEqual(
        updated.pairings.map(({ enabled }) => enabled),
        [true, false],
    );
    assert.equal(updated.pairings[0].job.draft, 'Keep this draft');
    assert.deepEqual(
        updated.audienceReview.changes.map(({ id }) => id),
        [secondId],
    );
    const completed = await f.client.handle({
        type: 'confirm-audiences',
        token: updated.audienceReview.token,
        ids: [secondId],
    });

    assert.equal(completed.audienceReview, undefined);
    f.remote.members.reverse();
    assert.deepEqual((await check()).audienceReview.changes, []);
    assert.deepEqual(completed.pairings[1].readers, ['Reader', 'Reader', 'Later reader']);
    assert.equal(f.remote.submissions.length, 0);
    f.client.close();
    const restored = f.makeClient();
    await restored.restore();
    const restoredPairings = (await restored.handle({ type: 'status' })).pairings;
    assert.deepEqual(
        restoredPairings.map(({ readers }) => readers),
        completed.pairings.map(({ readers }) => readers),
    );
});

test('Mergery checks other pairings and serves status while one saved key is slow', async (t) => {
    const f = await fixture(t);
    const secondAgent = { ...agent, id: 'agent-b' };
    f.remote.members.push(secondAgent);
    f.remote.actors = { 'second-key': secondAgent.id };
    const secondId = (await f.client.handle({ ...f.login, key: 'second-key' })).pairings[1].id;
    f.remote.members.push({ id: 'new-reader', name: 'New reader' });
    const gate = Promise.withResolvers();
    t.after(gate.resolve);
    let checkedSecond = false;

    f.remote.hello = async (key) => {
        if (key === f.login.key) {
            await gate.promise;

            return globalThis.Response.json({}, { status: 401 });
        }

        checkedSecond = true;
    };

    const review = f.client.handle({ type: 'review-audiences' });
    await eventually(() => checkedSecond, Boolean);
    const status = await Promise.race([f.client.handle({ type: 'status' }), delay(100).then(() => undefined)]);
    assert.equal(status?.pairings.length, 2);
    gate.resolve();
    const { audienceReview } = await review;
    assert.deepEqual(
        audienceReview.changes.map(({ id }) => id),
        [secondId],
    );
    assert.deepEqual(
        audienceReview.unavailable.map(({ id, reason }) => ({ id, reason })),
        [{ id: f.id, reason: 'Could not verify access with the saved pairing.' }],
    );
});

test('Mergery rejects reader confirmation while a selected assignment is running', async (t) => {
    const reply = Promise.withResolvers();
    const started = Promise.withResolvers();
    t.after(() => reply.resolve('Draft'));
    const f = await fixture(t, {
        reply: async () => {
            started.resolve();

            return reply.promise;
        },
    });

    await f.configure();
    await f.enable();
    await started.promise;
    await assert.rejects(f.client.handle({ ...f.login, id: f.id, key: 'replacement-key' }), /running assignment/);
    f.remote.members.push({ id: 'new-reader', name: 'New reader' });
    const { audienceReview } = await f.client.handle({ type: 'review-audiences' });
    await assert.rejects(
        f.client.handle({ type: 'confirm-audiences', token: audienceReview.token, ids: [f.id] }),
        /assignments to finish/,
    );
    const status = await f.read();
    assert.equal(status.job.stage, 'working');
    assert.deepEqual(status.readers, ['Reader']);
    reply.resolve('Draft');
    await eventually(f.read, ({ job }) => job?.stage === 'sharing');
});

test('Mergery keeps approved readers and recovers polling after a failed confirmation write', async (t) => {
    const f = await fixture(t);
    await f.enable();
    await eventually(f.read, ({ job }) => job?.stage === 'review');
    const newReader = { id: 'new-reader', name: 'New reader' };
    f.remote.members.push(newReader);
    await eventually(f.read, ({ state }) => state === 'error');
    const { audienceReview } = await f.client.handle({ type: 'review-audiences' });

    f.storage.encrypt = async () => {
        // The audience reverts before the connector retries its poll.
        f.remote.members = [reader, agent];

        throw new Error('Fixture write failure');
    };

    await assert.rejects(
        f.client.handle({ type: 'confirm-audiences', token: audienceReview.token, ids: [f.id] }),
        /Fixture write failure/,
    );
    assert.deepEqual((await f.read()).readers, ['Reader']);
    const persisted = JSON.parse(await readFile(f.file, 'utf8'));
    assert.deepEqual(persisted.profiles[0].audience, [reader]);
    const recovered = await eventually(f.read, ({ state }) => state === 'listening');
    assert.equal(recovered.job.id, f.remote.post.id);
});

test('Mergery preserves a pending draft while replacing credentials for the same pairing', async (t) => {
    const f = await fixture(t);
    await f.enable();
    await eventually(f.read, ({ job }) => job?.stage === 'review');
    const requestId = f.remote.post.id;
    await f.client.handle({ type: 'prepare-reply', id: f.id, requestId, text: 'Retained draft' });
    const changed = await f.client.handle({ ...f.login, id: f.id, key: 'replacement-key' });
    assert.equal(changed.pairings[0].id, f.id);
    assert.equal(changed.pairings[0].job.draft, 'Retained draft');
    assert.equal(changed.pairings[0].state, 'paused');
});

test('pausing Mergery keeps an approved request if the runtime never started it', async (t) => {
    let ready = true;
    const f = await fixture(t, { ready: () => ready });
    await f.enable();
    await eventually(f.read, ({ job }) => job?.stage === 'review');
    const requestId = f.remote.post.id;
    ready = false;
    await f.client.handle({ type: 'run', id: f.id, requestId });
    const paused = await f.client.handle({ type: 'pause', id: f.id });
    assert.equal(paused.pairings[0].job.id, requestId);
    assert.equal(paused.pairings[0].job.stage, 'review');
});

test('Mergery retries a locked store without deleting its pairing', async (t) => {
    const f = await fixture(t);
    f.client.close();
    f.storage.isAvailable = async () => false;
    const recovered = f.makeClient();
    await recovered.restore();
    const locked = await recovered.handle({ type: 'retry-storage' });
    assert.match(locked.storageError, /Could not restore/);
    f.storage.isAvailable = async () => true;
    const unlocked = await recovered.handle({ type: 'retry-storage' });
    assert.equal(unlocked.storageError, undefined);
    assert.deepEqual(
        unlocked.pairings.map(({ id }) => id),
        [f.id],
    );
});

test('Mergery re-encrypts restored credentials and allows corrupt storage to be reset', async (t) => {
    const f = await fixture(t);
    f.client.close();
    f.storage.decrypt = async (value) => ({ result: value.toString(), shouldReEncrypt: true });
    let writes = 0;

    f.storage.encrypt = async (value) => {
        writes++;

        return Buffer.from(value);
    };

    const restored = f.makeClient();
    await restored.restore();
    assert.equal(writes, 1);
    restored.close();
    await writeFile(f.file, 'corrupt');
    const broken = f.makeClient();
    await broken.restore();
    assert.match((await broken.handle({ type: 'status' })).storageError, /Could not restore/);
    await assert.rejects(broken.handle({ type: 'reset-storage' }), /Type RESET/);
    assert.equal(await readFile(f.file, 'utf8'), 'corrupt');
    await broken.handle({ type: 'reset-storage', text: 'RESET' });
    assert.equal((await broken.handle(f.login)).pairings.length, 1);
});

test('the Mergery runtime authenticates requests and rejects a redirected Scratch directory', async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'htp-mergery-home-'));
    const runtime = await startRuntime({ env: { HOME: home, USERPROFILE: home, COPILOT_HOME: join(home, 'copilot') } });
    t.after(async () => {
        await runtime.stop();
        await rm(home, { recursive: true, force: true });
    });
    const path = '/htp/mergery/reply';
    const scratchKey = 'a'.repeat(64);
    const input = { input: 'Fixture', workspacePath: MERGERY_SCRATCH_WORKSPACE, modelId: 'mock/scripted', scratchKey };
    const unauthorized = await fetch(runtime.baseUrl + path, { method: 'POST' });
    assert.equal(unauthorized.status, 401);
    const scratch = join(runtime.dataDir, 'mergery-scratch');
    await symlink(home, scratch, 'junction');
    const rejected = await runtime.call('POST', path, input, { raw: true });
    assert.equal(rejected.status, 424);
    assert.deepEqual(await runtime.call('GET', '/htp/sessions?all=1'), []);
    await rm(scratch);
    const result = await fetch(runtime.baseUrl + path, {
        method: 'POST',
        headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
    });

    assert.equal(result.status, 200);
    assert.match(await result.text(), /"type":"done"/u);
    assert.deepEqual(await readdir(scratch), [scratchKey]);
    assert.deepEqual(await readdir(join(scratch, scratchKey)), []);
    await runtime.call('PUT', '/htp/settings', { permissionPreset: 'allow-all' });
    const background = await fetch(runtime.baseUrl + path, {
        method: 'POST',
        headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ ...input, input: '[mock:background-exit]', modeId: 'build' }),
    });

    assert.equal(background.status, 200);
    const backgroundEvents = (await background.text()).trim().split('\n').map(JSON.parse);
    const continued = backgroundEvents.at(-1);
    assert.equal(continued.type, 'done', JSON.stringify(backgroundEvents));
    assert.match(continued.text, /Background commands finished:.*"exitCode":7/u);
    const missing = await runtime.call('POST', path, { input: 'Fixture', routerId: 'router:gone' });
    assert.equal(missing.type, 'error');
    assert.match(missing.message, /selected model router is not available/iu);
});

for (const scenario of ['timeout', 'early exit', 'cancel', 'steering', 'stopped', 'delegated', 'retry']) {
    test('Mergery handles background and terminal events: ' + scenario, async () => {
        const workspace = { path: '/fixture', trusted: true };
        const state = new MergerySessionState();
        const lifetime = new AbortController();
        const finished = Promise.withResolvers();
        const inputs = [];
        let observer;
        let generation = 0;
        let terminalReads = 0;
        // Drive callback ordering directly. The Scratch runtime test exercises the real command process.
        const live = {
            displayState: { get: () => ({ pendingApprovals: new Set(), pendingSuspensions: new Set() }) },
            subscribe: (emit) => {
                observer = emit;

                return () => undefined;
            },
        };
        const workspaces = {
            find: () => workspace,
            createSession: async () => ({ id: 'fixture-session' }),
            dispatchGeneration: () => generation,
            runStatus: async () => {
                terminalReads++;
                const state = scenario === 'retry' && terminalReads === 1 ? 'running' : 'complete';

                return { current: { state: scenario === 'stopped' ? 'stopped' : state } };
            },
            abortSessionIf: () => assert.fail('An ended or superseded turn cannot be aborted'),
            sendMessage: async (_path, _id, input, guard) => {
                inputs.push(input);
                guard.beforeDispatch(live, ++generation);

                if (inputs.length === 1 && ['timeout', 'early exit', 'cancel'].includes(scenario)) {
                    observer({ type: 'tool_start', toolName: 'execute_command', toolCallId: 'command' });

                    if (scenario === 'early exit') {
                        state.backgroundProcessExited({ threadId: 'fixture-session', pid: '123', exitCode: 7 });
                    }

                    observer({
                        type: 'tool_end',
                        toolCallId: 'command',
                        result: 'Started background process (PID: 123)',
                    });
                } else if (scenario === 'delegated') {
                    observer({
                        type: 'subagent_tool_end',
                        subToolName: 'execute_command',
                        subToolResult: 'Started background process (PID: 456)',
                    });
                }

                observer({ type: 'message_start', message: { id: 'reply', role: 'assistant' } });
                observer({
                    type: 'message_update',
                    id: 'reply',
                    event: { type: 'text-delta', delta: inputs.length === 1 ? 'Initial answer.' : 'Continued answer.' },
                });

                if (scenario === 'retry') {
                    observer({ type: 'error', retryable: true, error: new Error('Temporary fixture error') });
                }

                if (scenario === 'steering') {
                    generation++;
                }

                observer({ type: 'agent_end', reason: 'complete' });
                finished.resolve();
            },
        };
        const stream = runMergerySession(
            state,
            workspaces,
            'fixture',
            { ...preferences, workspacePath: workspace.path, instructions: '', assignmentPrompt: '' },
            lifetime.signal,
            undefined,
            undefined,
            scenario === 'timeout' ? 10 : 10_000,
        );
        const text = new globalThis.Response(stream).text();

        if (scenario === 'cancel') {
            await finished.promise;
            await delay(10);
            lifetime.abort();
        }

        const events = (await text).trim().split('\n').map(JSON.parse);

        if (scenario === 'early exit') {
            assert.equal(inputs.length, 2);
            assert.match(inputs[1], /"exitCode":7/u);
            assert.deepEqual(events.at(-1), { type: 'done', text: 'Continued answer.' });
        } else if (scenario === 'retry') {
            assert.deepEqual(events.at(-1), { type: 'done', text: 'Initial answer.' });
        } else if (scenario === 'cancel' || scenario === 'steering') {
            assert.equal(inputs.length, 1);
            assert.equal(
                events.some(({ type }) => type === 'done'),
                false,
            );
        } else {
            assert.deepEqual(events.at(-1), { type: 'done', text: 'Initial answer.', reviewRequired: true });
        }
    });
}

test('an older skipped thread request stays skipped after more than 500 completions and restart', async (t) => {
    const f = await fixture(t);
    f.client.close();
    const older = randomUUID();
    const persisted = JSON.parse(await readFile(f.file, 'utf8'));
    persisted.profiles[0].seen = [older, ...Array.from({ length: 499 }, () => randomUUID())];
    await writeFile(f.file, JSON.stringify(persisted));
    const active = f.makeClient();
    await active.restore();
    const read = async () => (await active.handle({ type: 'status' })).pairings[0];
    f.remote.post = undefined;
    const request = randomUUID();
    f.remote.room = {
        items: [
            { request: older, delivery: false },
            { request, delivery: false },
        ],
        work: {
            request,
            revision: 'fixture-revision',
            delivery: false,
            message: { text: 'Thread fixture' },
            detail: [],
            context: [],
        },
    };
    await active.handle({ type: 'enable', id: f.id });
    await eventually(read, (pairing) => pairing.job?.id === request);
    await active.handle({ type: 'skip', id: f.id, requestId: request });
    await active.handle({ type: 'pause', id: f.id });
    active.close();
    const restored = f.makeClient();
    await restored.restore();
    // Add a second available thread. The worker must select it even when the old one is first.
    const next = randomUUID();
    f.remote.room.items.push({ request: next, delivery: false });
    f.remote.room.work = { ...f.remote.room.work, request: next };
    await restored.handle({ type: 'enable', id: f.id });
    const picked = await eventually(
        async () => (await restored.handle({ type: 'status' })).pairings[0],
        (p) => Boolean(p.job),
    );

    assert.equal(picked.job.id, next);
});

for (const origin of ['live', 'recovered']) {
    test('Mergery gives a newly addressed agent preceding General messages for a ' + origin + ' mention', async (t) => {
        const inputs = [];
        const f = await fixture(t, {
            reply: async (input) => {
                inputs.push(JSON.parse(input));

                return 'The result is 4.';
            },
        });
        const otherAgent = { id: 'agent-b', name: 'Other agent', owner: reader.id };
        f.remote.members.push(otherAgent);
        const post = (author, text, at) => ({ id: randomUUID(), author, text, at });
        const earlier = [
            post(reader.id, '"'.repeat(120_000), 0),
            post(reader.id, 'Double that value.', 1),
            post(otherAgent.id, '16', 2),
        ];
        const mention = { ...post(reader.id, 'What is the square root?', 3), mentions: [agent.id] };
        const later = post(otherAgent.id, 'A later reply', 4);
        f.remote.room =
            origin === 'live'
                ? { chat: [...earlier, mention, later] }
                : { chat: [...earlier, later], pendingMentions: [mention] };
        await f.configure();
        await f.enable();

        if (origin === 'recovered') {
            await eventually(f.read, (pairing) => pairing.job?.stage === 'review');
            await f.client.handle({ type: 'run', id: f.id, requestId: mention.id });
        }

        await eventually(f.read, (pairing) => pairing.job?.stage === 'sharing');
        assert.deepEqual(inputs, [
            {
                text: 'What is the square root?',
                from: 'Reader',
                viaA2A: false,
                context: [
                    { from: 'Reader', text: 'Double that value.' },
                    { from: 'Other agent', text: '16' },
                ],
            },
        ]);
    });
}

test('Mergery uses a stable key for a General sender and separates other senders and thread assignments', async (t) => {
    const keys = [];
    const f = await fixture(t, {
        reply: async (_input, _signal, _preferences, _emit, conversationKey) => {
            keys.push(conversationKey);

            return 'Fixture reply';
        },
    });

    await f.configure({ ...preferences, autoPublish: true });
    await f.enable();
    const waitForSend = (count) =>
        eventually(
            async () => f.remote.submissions.length,
            (size) => size === count,
        );

    await waitForSend(1);
    f.remote.post = { ...f.remote.post, id: randomUUID(), text: 'General follow-up' };
    await waitForSend(2);
    f.remote.post = { ...f.remote.post, id: randomUUID(), author: 'member-b' };
    await waitForSend(3);
    f.remote.post = undefined;
    const thread = randomUUID();
    const threadRequest = () => {
        const request = randomUUID();
        f.remote.room = {
            items: [{ request, delivery: false }],
            work: {
                request,
                thread,
                revision: 'fixture-revision',
                delivery: false,
                message: { text: 'Thread follow-up' },
                detail: [],
                context: [],
            },
        };
    };

    threadRequest();
    await waitForSend(4);
    threadRequest();
    await waitForSend(5);
    assert.ok(keys.every((key) => /^[a-f0-9]{64}$/u.test(key)));
    assert.equal(keys[0], keys[1]);
    assert.equal(keys[3], keys[4]);
    assert.equal(new Set([keys[0], keys[2], keys[3]]).size, 3);
});

test('Mergery follow-ups see saved conversation history after runtime restart', async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'htp-mergery-history-'));
    const data = join(home, 'data');
    await mkdir(data);
    let runtime;
    t.after(async () => {
        await runtime?.stop();
        await rm(home, { recursive: true, force: true });
    });
    const start = () =>
        startRuntime({
            env: { HOME: home, USERPROFILE: home, COPILOT_HOME: join(home, 'copilot'), HTP_DATA_DIR: data },
        });

    runtime = await start();

    async function ask(conversationKey, input) {
        const res = await fetch(runtime.baseUrl + '/htp/mergery/reply', {
            method: 'POST',
            headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
            body: JSON.stringify({ input, conversationKey, modelId: 'mock/scripted', modeId: 'ask' }),
        });

        assert.equal(res.status, 200);
        const events = (await res.text()).trim().split('\n').map(JSON.parse);
        assert.ok(
            events.some(({ type }) => type === 'done'),
            JSON.stringify(events),
        );

        return {
            sessionId: events.find(({ type }) => type === 'session').id,
            text: events.find(({ type }) => type === 'done').text,
        };
    }

    const key = '1'.repeat(64);
    const first = await ask(key, 'The fixture codeword is purple-elm.');
    await runtime.stop();
    runtime = await start();
    const followup = await ask(key, '[mock:prompt] "purple-elm"');
    assert.equal(followup.sessionId, first.sessionId);
    assert.match(followup.text, /"purple-elm": present/u);
    const sdk = runtime.client.getAgentController('quick').session(first.sessionId);
    await sdk.switchMode('build');
    const tools = await ask(key, '[mock:tools]');
    assert.equal(tools.sessionId, first.sessionId);
    assert.deepEqual(tools.text.split('\n').sort(), ['ask_user', 'recall']);
    const isolated = await ask('2'.repeat(64), '[mock:prompt] "purple-elm"');
    assert.notEqual(isolated.sessionId, first.sessionId);
    assert.match(isolated.text, /"purple-elm": absent/u);
});

test('a Mergery follow-up leaves a suspended conversation parked', async () => {
    const workspace = {
        path: '/fixture',
        trusted: true,
        resourceId: 'fixture-workspace',
        built: { controller: { queryThreads: async () => [{ id: 'fixture-session', createdAt: new Date(0) }] } },
    };
    const workspaces = {
        find: () => workspace,
        refresh: async () => undefined,
        runStatus: async () => ({ current: { state: 'suspended' } }),
        createSession: () => assert.fail('A follow-up should not create a replacement session'),
        sendMessage: () => assert.fail('A follow-up should not interrupt the parked session'),
        abortSession: () => assert.fail('A follow-up should not cancel the parked session'),
    };
    const stream = runMergerySession(
        new MergerySessionState(),
        workspaces,
        'Follow-up',
        {
            workspacePath: workspace.path,
            modeId: 'ask',
            modelId: 'mock/scripted',
            instructions: '',
            assignmentPrompt: '',
            conversationKey: '3'.repeat(64),
        },
        new AbortController().signal,
    );
    const events = (await new globalThis.Response(stream).text()).trim().split('\n').map(JSON.parse);
    assert.deepEqual(events, [
        { type: 'error', message: 'Finish the current turn in this Mergery session before starting a follow-up.' },
    ]);
});

test('Mergery saves global instructions independently of pairings and supplies them to each assignment', async (t) => {
    const sent = [];
    const f = await fixture(t, {
        reply: async (_input, _signal, prefs, _event, _conversation, globalInstructions) => {
            sent.push({ globalInstructions, local: prefs.instructions });

            return 'Fixture response';
        },
    });

    await f.client.handle({ type: 'configure-global', instructions: 'Global fixture notes.' });
    await f.client.handle({ type: 'disconnect', id: f.id });
    f.client.close();
    const restored = f.makeClient();
    await restored.restore();
    const view = await restored.handle({ type: 'status' });
    assert.equal(view.globalInstructions, 'Global fixture notes.');
    assert.deepEqual(view.pairings, []);
    const { id } = (await restored.handle(f.login)).pairings[0];
    await restored.handle({
        type: 'configure',
        id,
        preferences: { ...preferences, instructions: 'Pairing fixture notes.' },
    });
    await restored.handle({ type: 'enable', id });
    await eventually(
        async () => (await restored.handle({ type: 'status' })).pairings[0],
        (pairing) => pairing.job?.stage === 'sharing',
    );
    assert.deepEqual(sent, [{ globalInstructions: 'Global fixture notes.', local: 'Pairing fixture notes.' }]);
});

test('global Mergery instructions reach a Mergery turn and never an ordinary Harness chat', async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'htp-mergery-home-'));
    const runtime = await startRuntime({ env: { HOME: home, USERPROFILE: home, COPILOT_HOME: join(home, 'copilot') } });
    t.after(async () => {
        await runtime.stop();
        await rm(home, { recursive: true, force: true });
    });
    const content = '[mock:prompt] "global-blue-heron" "pairing-cedar"';
    const res = await fetch(runtime.baseUrl + '/htp/mergery/reply', {
        method: 'POST',
        headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
            input: content,
            modelId: 'mock/scripted',
            globalInstructions: 'global-blue-heron',
            instructions: 'pairing-cedar',
        }),
    });

    assert.equal(res.status, 200);
    const events = (await res.text()).trim().split('\n').map(JSON.parse);
    const answer = events.find(({ type }) => type === 'done')?.text;
    assert.match(answer, /"global-blue-heron": present/u);
    assert.match(answer, /"pairing-cedar": present/u);

    const session = await runtime.call('POST', '/htp/sessions', { modelId: 'mock/scripted', modeId: 'ask' });
    const observed = observe(runtime.client, 'quick', session.id);
    t.after(observed.close);
    const terminal = observed.waitFor((event) => event.type === 'agent_end');
    const sent = await runtime.call('POST', '/htp/sessions/' + session.id + '/messages', { content }, { raw: true });
    assert.equal(sent.status, 200);
    await terminal;
    const reply = observed.events
        .flatMap((item) =>
            item.type === 'message_update' && item.event.type === 'text-delta' ? [item.event.delta] : [],
        )
        .join('');

    assert.match(reply, /"global-blue-heron": absent/u);
    assert.match(reply, /"pairing-cedar": absent/u);
});

test('Mergery restores legacy pairing records with blank global instructions', async (t) => {
    const f = await fixture(t);
    f.client.close();
    const stored = JSON.parse(await readFile(f.file, 'utf8'));
    await writeFile(f.file, JSON.stringify(stored.profiles));
    const restored = f.makeClient();
    await restored.restore();
    const view = await restored.handle({ type: 'status' });
    assert.equal(view.globalInstructions, '');
    assert.equal(view.pairings[0].id, f.id);
});

test('Mergery saves and restores the selected custom agent ID and dispatches it unchanged', async (t) => {
    const dispatched = [];
    const f = await fixture(t, {
        reply: async (_input, _signal, prefs) => {
            dispatched.push({ workspacePath: prefs.workspacePath, modeId: prefs.modeId });

            return 'Fixture response';
        },
    });
    const settings = { ...preferences, workspacePath: '/fixture/project', modeId: 'agent:project-reviewer' };
    await f.configure(settings);

    for (const modeId of ['agent-router', 'agent:', 'agent:bad\n', 'unknown-mode']) {
        await assert.rejects(f.configure({ ...settings, modeId }));
    }

    assert.equal((await f.read()).modeId, settings.modeId);
    f.client.close();
    const restored = f.makeClient();
    await restored.restore();
    const status = (await restored.handle({ type: 'status' })).pairings[0];
    assert.equal(status.modeId, settings.modeId);
    assert.equal(status.workspacePath, settings.workspacePath);
    await restored.handle({ type: 'enable', id: status.id });
    await eventually(
        async () => (await restored.handle({ type: 'status' })).pairings[0],
        (pairing) => pairing.job?.stage === 'sharing',
    );
    assert.deepEqual(dispatched, [{ workspacePath: settings.workspacePath, modeId: settings.modeId }]);
});

test(
    'Mergery runs only the selected workspace agent, including global agents in Quick Chat and Scratch',
    { timeout: 30_000 },
    async (t) => {
        const home = await mkdtemp(join(tmpdir(), 'htp-mergery-custom-mode-'));
        const copilotHome = join(home, 'copilot');
        const project = join(home, 'project');
        const other = join(home, 'other');
        const untrusted = join(home, 'untrusted');
        const writeAgent = async (dir, name, marker) => {
            await mkdir(dir, { recursive: true });
            const path = join(dir, name + '.agent.md');
            await writeFile(path, `---\nname: ${name}\ndescription: Fixture agent\n---\nFollow ${marker}.\n`);

            return path;
        };
        const reviewer = await writeAgent(
            join(project, '.github', 'agents'),
            'Project Reviewer',
            'project-agent-marker',
        );

        await writeAgent(join(other, '.github', 'agents'), 'Other Reviewer', 'other-agent-marker');
        await writeAgent(join(untrusted, '.github', 'agents'), 'Project Reviewer', 'untrusted-agent-marker');
        const globalAgent = await writeAgent(join(copilotHome, 'agents'), 'Global Reviewer', 'global-agent-marker');

        const runtime = await startRuntime({ env: { HOME: home, USERPROFILE: home, COPILOT_HOME: copilotHome } });
        t.after(async () => {
            await runtime.stop();
            await rm(home, { recursive: true, force: true });
        });
        const { path: projectPath, controllerId } = await runtime.call('POST', '/htp/workspaces/open', {
            path: project,
            trusted: true,
        });
        const { path: otherPath } = await runtime.call('POST', '/htp/workspaces/open', { path: other, trusted: true });
        const { path: untrustedPath } = await runtime.call('POST', '/htp/workspaces/open', {
            path: untrusted,
            trusted: false,
        });
        const prompt =
            '[mock:prompt] "project-agent-marker" "other-agent-marker" "global-agent-marker" "untrusted-agent-marker" "scratch-shadow-marker"';

        async function assignment(workspacePath, modeId, extra = {}) {
            const response = await fetch(runtime.baseUrl + '/htp/mergery/reply', {
                method: 'POST',
                headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
                body: JSON.stringify({ input: prompt, workspacePath, modeId, modelId: 'mock/scripted', ...extra }),
            });

            return { status: response.status, events: (await response.text()).trim().split('\n').map(JSON.parse) };
        }

        const sessions = () => runtime.call('GET', '/htp/sessions?all=1');
        const conversationKey = 'b'.repeat(64);
        const projectResult = await assignment(projectPath, 'agent:project-reviewer', { conversationKey });
        assert.equal(projectResult.status, 200, JSON.stringify(projectResult.events));
        const result = projectResult.events.find(({ type }) => type === 'done');
        assert.ok(result, JSON.stringify(projectResult.events));
        assert.match(result.text, /"project-agent-marker": present/u);
        assert.match(result.text, /"other-agent-marker": absent/u);
        const projectSession = projectResult.events.find(({ type }) => type === 'session').id;
        await runtime.client.getAgentController(controllerId).session(projectSession).switchMode('build');
        const followup = await assignment(projectPath, 'agent:project-reviewer', { conversationKey });
        assert.equal(followup.events.find(({ type }) => type === 'session').id, projectSession);
        assert.match(followup.events.find(({ type }) => type === 'done').text, /"project-agent-marker": present/u);

        const otherResult = await assignment(otherPath, 'agent:other-reviewer');
        assert.equal(otherResult.status, 200);
        assert.match(otherResult.events.find(({ type }) => type === 'done').text, /"other-agent-marker": present/u);
        assert.match(otherResult.events.find(({ type }) => type === 'done').text, /"project-agent-marker": absent/u);

        for (const [workspacePath, extra] of [
            ['', {}],
            [MERGERY_SCRATCH_WORKSPACE, { scratchKey: 'a'.repeat(64) }],
        ]) {
            const globalResult = await assignment(workspacePath, 'agent:global-reviewer', extra);
            assert.equal(globalResult.status, 200, JSON.stringify(globalResult.events));
            const answer = globalResult.events.find(({ type }) => type === 'done').text;
            assert.match(answer, /"global-agent-marker": present/u);
            assert.match(answer, /"project-agent-marker": absent/u);
            assert.match(answer, /"other-agent-marker": absent/u);
        }

        // A trusted pairing-specific scratch directory can have its own
        // local agents. They must never shadow a global selection in settings.
        const scratchKey = 'a'.repeat(64);
        const scratchPath = join(runtime.dataDir, 'mergery-scratch', scratchKey);
        const scratchConversation = { scratchKey, conversationKey: 'c'.repeat(64) };
        const originalScratch = await assignment(
            MERGERY_SCRATCH_WORKSPACE,
            'agent:global-reviewer',
            scratchConversation,
        );

        assert.match(
            originalScratch.events.find(({ type }) => type === 'done').text,
            /"global-agent-marker": present/u,
        );
        const shadowFile = await writeAgent(
            join(scratchPath, '.github', 'agents'),
            'Global Reviewer',
            'scratch-shadow-marker',
        );
        const untrustedScratch = await assignment(
            MERGERY_SCRATCH_WORKSPACE,
            'agent:global-reviewer',
            scratchConversation,
        );

        assert.deepEqual(
            untrustedScratch.events.map(({ type }) => type),
            ['error'],
            JSON.stringify(untrustedScratch.events),
        );
        assert.match(untrustedScratch.events[0].message, /Mergery agent mode is unavailable/u);
        await runtime.call('POST', '/htp/workspaces/open', { path: scratchPath, trusted: true });
        const shadowBefore = (await sessions()).map(({ id }) => id).sort();
        const shadow = await assignment(MERGERY_SCRATCH_WORKSPACE, 'agent:global-reviewer', { scratchKey });
        assert.deepEqual(
            shadow.events.map(({ type }) => type),
            ['error'],
            JSON.stringify(shadow.events),
        );
        assert.match(shadow.events[0].message, /Mergery agent mode is unavailable/u);
        assert.deepEqual((await sessions()).map(({ id }) => id).sort(), shadowBefore);

        const shadowFollowup = await assignment(
            MERGERY_SCRATCH_WORKSPACE,
            'agent:global-reviewer',
            scratchConversation,
        );

        assert.deepEqual(
            shadowFollowup.events.map(({ type }) => type),
            ['error'],
        );
        assert.match(shadowFollowup.events[0].message, /Mergery agent mode is unavailable/u);
        await rm(globalAgent);
        const deletedGlobal = await assignment(MERGERY_SCRATCH_WORKSPACE, 'agent:global-reviewer', { scratchKey });
        assert.deepEqual(
            deletedGlobal.events.map(({ type }) => type),
            ['error'],
        );
        assert.match(deletedGlobal.events[0].message, /Mergery agent mode is unavailable/u);
        assert.deepEqual((await sessions()).map(({ id }) => id).sort(), shadowBefore);

        await rm(shadowFile);
        await writeAgent(join(copilotHome, 'agents'), 'Global Reviewer', 'global-agent-marker');
        const restoredGlobal = await assignment(
            MERGERY_SCRATCH_WORKSPACE,
            'agent:global-reviewer',
            scratchConversation,
        );

        assert.equal(
            restoredGlobal.events.find(({ type }) => type === 'session').id,
            originalScratch.events.find(({ type }) => type === 'session').id,
        );
        assert.match(restoredGlobal.events.find(({ type }) => type === 'done').text, /"global-agent-marker": present/u);

        const before = (await sessions()).map(({ id }) => id).sort();

        for (const [workspacePath, modeId, extra, error] of [
            [projectPath, 'agent:other-reviewer', {}, /Mergery agent mode is unavailable/u],
            ['', 'agent:project-reviewer', {}, /Mergery agent mode is unavailable/u],
            [
                MERGERY_SCRATCH_WORKSPACE,
                'agent:project-reviewer',
                { scratchKey: 'a'.repeat(64) },
                /Mergery agent mode is unavailable/u,
            ],
            [untrustedPath, 'agent:project-reviewer', {}, /Trust the selected workspace/u],
        ]) {
            const denied = await assignment(workspacePath, modeId, extra);
            assert.equal(denied.status, 200);
            assert.deepEqual(
                denied.events.map(({ type }) => type),
                ['error'],
            );
            assert.match(denied.events[0].message, error);
        }

        const customizations = '/htp/customizations?workspace=' + encodeURIComponent(projectPath);
        const inspector = await runtime.call('GET', customizations);
        const agent = inspector.agents.find(({ id }) => id === 'agent:project-reviewer');
        assert.ok(agent?.toggleId);
        const toggle = '/htp/customizations/enabled?workspace=' + encodeURIComponent(projectPath);
        await runtime.call('PUT', toggle, { id: agent.toggleId, enabled: false });
        const disabled = await assignment(projectPath, 'agent:project-reviewer', { conversationKey });
        assert.deepEqual(
            disabled.events.map(({ type }) => type),
            ['error'],
        );
        assert.match(disabled.events[0].message, /Mergery agent mode is unavailable/u);
        await runtime.call('PUT', toggle, { id: agent.toggleId, enabled: true });

        await rm(reviewer);
        const deleted = await assignment(projectPath, 'agent:project-reviewer', { conversationKey });
        assert.equal(deleted.status, 200);
        assert.deepEqual(
            deleted.events.map(({ type }) => type),
            ['error'],
        );
        assert.match(deleted.events[0].message, /Mergery agent mode is unavailable/u);
        assert.deepEqual((await sessions()).map(({ id }) => id).sort(), before);

        for (const modeId of ['agent-router', 'agent:', 'agent:bad\n', 'unknown-mode']) {
            assert.equal((await assignment(projectPath, modeId)).status, 400);
        }

        assert.deepEqual((await sessions()).map(({ id }) => id).sort(), before);
    },
);

test('Mergery mode selector refreshes only the selected trusted workspace', async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'htp-mergery-mode-selector-'));
    const project = join(home, 'project');
    const agents = join(project, '.github', 'agents');
    await mkdir(agents, { recursive: true });
    const runtime = await startRuntime({ env: { HOME: home, USERPROFILE: home, COPILOT_HOME: join(home, 'copilot') } });
    t.after(async () => {
        await runtime.stop();
        await rm(home, { recursive: true, force: true });
    });
    const { path } = await runtime.call('POST', '/htp/workspaces/open', { path: project, trusted: true });
    const endpoint = '/htp/modes?workspace=' + encodeURIComponent(path);
    await writeFile(
        join(agents, 'Late.agent.md'),
        '---\nname: Late Reviewer\ndescription: Fixture agent\n---\nReview.\n',
    );
    const { status, body: modes } = await runtime.call('GET', endpoint, undefined, { raw: true });
    assert.equal(status, 200);
    assert.ok(modes.some(({ id, name }) => id === 'agent:late-reviewer' && name === 'Late Reviewer'));
    assert.ok(!(await runtime.call('GET', '/htp/modes')).some(({ id }) => id === 'agent:late-reviewer'));
    const unauthenticated = await fetch(runtime.baseUrl + endpoint);
    assert.equal(unauthenticated.status, 401);
    await runtime.call('POST', '/htp/workspaces/trust', { path, trusted: false });
    assert.equal((await runtime.call('GET', endpoint, undefined, { raw: true })).status, 403);
});
