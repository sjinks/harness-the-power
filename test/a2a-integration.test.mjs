import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startRuntime } from './helpers/runtime.mjs';

const adminPath = '/htp/a2a';
const cardPath = '/api/.well-known/fixture/agent-card.json';
const rpcPath = '/api/a2a/fixture';
const configuration = { enabled: true, requireAuthentication: true };

async function fixture(t, { corruptA2aStorage = false } = {}) {
    const root = await mkdtemp(join(tmpdir(), 'htp-a2a-integration-'));
    let runtime;
    t.after(async () => {
        try {
            await runtime?.stop();
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
    const home = join(root, 'home');
    const workspacePath = join(root, 'workspace');
    await mkdir(home);
    await mkdir(workspacePath);
    await writeFile(join(workspacePath, 'README.md'), '# A2A integration fixture\n');
    // Only the provider is mocked by startRuntime: HTTP routers, listener, workspace service and storage are real.
    // An empty HOME and workspace avoid personal configuration, MCP servers and external bridges.
    const dataDir = join(root, 'data');
    await mkdir(dataDir);

    if (corruptA2aStorage) {
        await writeFile(join(dataDir, 'a2a.db'), 'Not a SQLite database');
    }

    runtime = await startRuntime({
        env: { HOME: home, USERPROFILE: home, HTP_PORT: '0', HTP_DATA_DIR: dataDir },
    });

    return { runtime, workspacePath, dataDir };
}

async function manage(runtime, method, path = adminPath, body) {
    const response = await runtime.call(method, path, body, { raw: true });
    assert.equal(response.status, 200, `${method} ${path}`);

    return response.body;
}

async function request(baseUrl, path, { method = 'GET', token, body } = {}) {
    const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
            'content-type': 'application/json',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
    });
    const text = await response.text();

    return { status: response.status, text };
}

async function publish(runtime, workspacePath) {
    const opened = await runtime.call(
        'POST',
        '/htp/workspaces/open',
        { path: workspacePath, trusted: true },
        { raw: true },
    );

    assert.equal(opened.status, 200);
    assert.equal(opened.body.trusted, true);

    return manage(runtime, 'POST', `${adminPath}/publications`, {
        id: 'fixture',
        workspacePath,
        name: 'Published fixture',
    });
}

// Regression: optional protocol storage must not prevent local work or require a runtime restart after repair.
test('corrupt A2A storage leaves local sessions available and settings can recover after repair', async (t) => {
    const { runtime, workspacePath, dataDir } = await fixture(t, { corruptA2aStorage: true });
    const failed = await manage(runtime, 'GET');
    assert.equal(failed.status, 'error');
    assert.equal(failed.url, null);

    const opened = await runtime.call('POST', '/htp/workspaces/open', { path: workspacePath, trusted: true });
    assert.equal(opened.trusted, true);
    const session = await runtime.call('POST', '/htp/sessions', { workspacePath });
    assert.equal(typeof session.id, 'string');
    const sessions = await runtime.call('GET', `/htp/sessions?workspace=${encodeURIComponent(workspacePath)}`);
    assert.ok(sessions.some((entry) => entry.id === session.id));

    const retry = await runtime.call('PUT', adminPath, configuration, { raw: true });
    assert.equal(retry.status, 503);
    assert.equal((await manage(runtime, 'GET')).status, 'error');

    // Preserve the corrupt fixture for inspection rather than silently replacing real user data.
    await rename(join(dataDir, 'a2a.db'), join(dataDir, 'a2a.corrupt.db'));
    const recovered = await manage(runtime, 'PUT', adminPath, configuration);
    assert.equal(recovered.status, 'ready');
    assert.ok(recovered.url.startsWith('http://127.0.0.1:'));
    await publish(runtime, workspacePath);
    const caller = await manage(runtime, 'POST', `${adminPath}/callers`, { name: 'Recovered', agentIds: ['fixture'] });
    assert.equal((await request(recovered.url, cardPath, { token: caller.token })).status, 200);
});

// Regression: disabled, corrupt protocol storage needs an explicit local recovery path without losing conversations.
test('confirmed reset archives unavailable A2A storage and restores conversation deletion', async (t) => {
    const { runtime, workspacePath, dataDir } = await fixture(t, { corruptA2aStorage: true });
    const failed = await manage(runtime, 'GET');
    assert.equal(failed.enabled, false);
    assert.equal(failed.storageUnavailable, true);
    await runtime.call('POST', '/htp/workspaces/open', { path: workspacePath, trusted: true });
    const session = await runtime.call('POST', '/htp/sessions', { workspacePath });
    const deletionPath = `/htp/sessions/${session.id}?workspace=${encodeURIComponent(workspacePath)}`;
    assert.equal((await runtime.call('DELETE', deletionPath, undefined, { raw: true })).status, 503);

    for (const confirmation of [undefined, 'reset a2a storage', 'RESET A2A STORAGE ']) {
        const rejected = await runtime.call('POST', `${adminPath}/reset`, { confirmation }, { raw: true });
        assert.equal(rejected.status, 400);
        assert.equal(await readFile(join(dataDir, 'a2a.db'), 'utf8'), 'Not a SQLite database');
    }

    const reset = await manage(runtime, 'POST', `${adminPath}/reset`, { confirmation: 'RESET A2A STORAGE' });
    assert.equal(reset.enabled, false);
    assert.equal(reset.status, 'off');
    assert.equal(reset.url, null);
    assert.notEqual(reset.storageUnavailable, true);
    assert.deepEqual(reset.publications, []);
    assert.deepEqual(reset.callers, []);
    const archives = (await readdir(dataDir)).filter((name) => name.startsWith('a2a-reset-'));
    assert.equal(archives.length, 1);
    assert.equal(await readFile(join(dataDir, archives[0], 'a2a.db'), 'utf8'), 'Not a SQLite database');
    const sessions = await runtime.call('GET', `/htp/sessions?workspace=${encodeURIComponent(workspacePath)}`);
    assert.ok(sessions.some((entry) => entry.id === session.id));
    assert.equal((await runtime.call('DELETE', deletionPath, undefined, { raw: true })).status, 200);

    const duplicate = await runtime.call(
        'POST',
        `${adminPath}/reset`,
        { confirmation: 'RESET A2A STORAGE' },
        { raw: true },
    );

    assert.equal(duplicate.status, 409);
    assert.deepEqual(
        (await readdir(dataDir)).filter((name) => name.startsWith('a2a-reset-')),
        archives,
    );
});

// Regression: framework-public routes must not make any A2A administration operation public.
test('runtime A2A defaults to off and every administrative endpoint requires the local bearer', async (t) => {
    const { runtime, workspacePath } = await fixture(t);
    const status = await manage(runtime, 'GET');
    assert.equal(status.enabled, false);
    assert.equal(status.status, 'off');
    assert.equal(status.url, null);
    assert.equal(status.requireAuthentication, true);
    assert.equal(status.loopbackOnly, true);
    assert.deepEqual(status.publications, []);
    assert.deepEqual(status.callers, []);

    const operations = [
        { method: 'GET', path: adminPath },
        { method: 'PUT', path: adminPath, body: configuration },
        { method: 'POST', path: `${adminPath}/reset`, body: { confirmation: 'RESET A2A STORAGE' } },
        {
            method: 'POST',
            path: `${adminPath}/publications`,
            body: { id: 'fixture', workspacePath, name: 'Fixture' },
        },
        { method: 'DELETE', path: `${adminPath}/publications/fixture` },
        { method: 'POST', path: `${adminPath}/callers`, body: { name: 'Caller', agentIds: ['fixture'] } },
        { method: 'DELETE', path: `${adminPath}/callers/missing` },
    ];

    for (const operation of operations) {
        for (const token of [undefined, 'invalid-runtime-token']) {
            const response = await request(runtime.baseUrl, operation.path, { ...operation, token });
            assert.equal(response.status, 401, `${operation.method} ${operation.path}`);
        }
    }

    assert.deepEqual(await manage(runtime, 'GET'), status, 'denied mutations leave configuration unchanged');
    assert.equal((await request(runtime.baseUrl, cardPath)).status, 404);
    assert.equal((await request(runtime.baseUrl, rpcPath, { method: 'POST', body: {} })).status, 404);
});

// Regression: enabling the facade must create a separate authenticated socket, not expose native/admin routers.
test('runtime enables an isolated authenticated listener and disabling closes its socket', async (t) => {
    const { runtime, workspacePath } = await fixture(t);
    await publish(runtime, workspacePath);
    const caller = await manage(runtime, 'POST', `${adminPath}/callers`, { name: 'Caller', agentIds: ['fixture'] });
    const enabled = await manage(runtime, 'PUT', adminPath, configuration);
    assert.equal(enabled.enabled, true);
    assert.equal(enabled.status, 'ready');
    assert.equal(enabled.requireAuthentication, true);
    assert.equal(enabled.anonymousIdentity, null);
    const listener = new URL(enabled.url);
    assert.equal(listener.protocol, 'http:');
    assert.equal(listener.hostname, '127.0.0.1');
    assert.notEqual(listener.origin, runtime.baseUrl);
    assert.deepEqual(await manage(runtime, 'PUT', adminPath, configuration), enabled, 're-enabling keeps the listener');

    for (const token of [undefined, 'invalid-caller-token', 'test-token']) {
        assert.equal((await request(enabled.url, cardPath, { token })).status, 401);
        assert.equal((await request(enabled.url, rpcPath, { method: 'POST', token, body: {} })).status, 401);
    }

    const cardResponse = await request(enabled.url, cardPath, { token: caller.token });
    assert.equal(cardResponse.status, 200);
    const card = JSON.parse(cardResponse.text);
    assert.equal(card.name, 'Published fixture');
    assert.equal(card.url, `${enabled.url}${rpcPath}`);
    assert.deepEqual(card.security, [{ bearer: [] }]);

    for (const path of [adminPath, '/htp/settings', '/api/agents', '/api/agent-controller']) {
        assert.equal((await request(enabled.url, path, { token: caller.token })).status, 404, path);
    }

    assert.equal((await request(runtime.baseUrl, adminPath, { token: caller.token })).status, 401);
    // Exercise the real native Mastra agent ID as well as the publication ID, with and without local authentication.
    const agents = await runtime.call('GET', '/api/agents');
    const agentIds = Object.keys(agents);
    assert.ok(agentIds.length > 0, 'the native agent router is available on the main server');

    for (const id of ['fixture', ...agentIds]) {
        const paths = [`/api/.well-known/${id}/agent-card.json`, `/api/a2a/${id}`];

        for (const path of paths) {
            const method = path.includes('/a2a/') ? 'POST' : 'GET';
            assert.equal((await request(runtime.baseUrl, path, { method })).status, 404, path);
            assert.equal(
                (await runtime.call(method, path, method === 'POST' ? {} : undefined, { raw: true })).status,
                404,
                path,
            );
        }
    }

    const disabled = await manage(runtime, 'PUT', adminPath, { enabled: false, requireAuthentication: true });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.status, 'off');
    assert.equal(disabled.url, null);
    await assert.rejects(
        request(enabled.url, cardPath, { token: caller.token }),
        (error) => error.cause?.code === 'ECONNREFUSED',
        'disable acknowledgement means the listening socket is closed, not merely returning 404',
    );
    assert.equal((await manage(runtime, 'GET')).status, 'off', 'the administrative server remains available');
});

// Regression: unsupported remote-binding fields must be rejected, not ignored or applied to either server.
test('runtime rejects remote configuration without changing its active loopback listener', async (t) => {
    const { runtime } = await fixture(t);
    const enabled = await manage(runtime, 'PUT', adminPath, configuration);

    for (const extra of [
        { host: '0.0.0.0' },
        { hostname: '::' },
        { remote: true },
        { url: 'https://example.invalid' },
    ]) {
        const response = await runtime.call('PUT', adminPath, { ...configuration, ...extra }, { raw: true });
        assert.equal(response.status, 400, JSON.stringify(extra));
        assert.deepEqual(await manage(runtime, 'GET'), enabled);
        assert.equal(
            (await request(enabled.url, cardPath)).status,
            401,
            'the original listener still requires authentication',
        );
    }
});

// Regression: administrative publication and credential changes must immediately govern the protocol listener.
test('runtime wires publication, caller allowlists, revocation and unpublication to live discovery', async (t) => {
    const { runtime, workspacePath } = await fixture(t);
    const unavailable = await runtime.call(
        'POST',
        `${adminPath}/publications`,
        { id: 'fixture', workspacePath, name: 'Published fixture' },
        { raw: true },
    );

    assert.equal(unavailable.status, 404, 'a closed workspace cannot be published');
    const published = await publish(runtime, workspacePath);
    assert.deepEqual(published.publications, [
        { id: 'fixture', workspacePath, name: 'Published fixture', active: true, available: true },
    ]);
    const invalidCaller = await runtime.call(
        'POST',
        `${adminPath}/callers`,
        { name: 'Invalid', agentIds: ['unpublished'] },
        { raw: true },
    );

    assert.equal(invalidCaller.status, 400);
    await manage(runtime, 'POST', `${adminPath}/publications`, {
        id: 'other',
        workspacePath,
        name: 'Other publication',
    });
    const first = await manage(runtime, 'POST', `${adminPath}/callers`, { name: 'First', agentIds: ['fixture'] });
    const second = await manage(runtime, 'POST', `${adminPath}/callers`, {
        name: 'Second',
        agentIds: ['fixture', 'other'],
    });

    assert.match(first.token, /^htp_a2a_[\w-]{43}$/u);
    assert.notEqual(first.token, second.token);
    assert.notEqual(first.id, second.id);
    const enabled = await manage(runtime, 'PUT', adminPath, configuration);
    assert.equal(enabled.callers.length, 2);
    assert.equal(JSON.stringify(enabled).includes(first.token), false, 'raw credentials are issuance-only');
    assert.equal(JSON.stringify(enabled).includes(second.token), false);
    assert.equal((await request(enabled.url, cardPath, { token: first.token })).status, 200);
    assert.equal(
        (await request(enabled.url, '/api/.well-known/unpublished/agent-card.json', { token: first.token })).status,
        404,
    );
    const otherCardPath = '/api/.well-known/other/agent-card.json';
    assert.equal((await request(enabled.url, otherCardPath, { token: first.token })).status, 404);
    assert.equal((await request(enabled.url, otherCardPath, { token: second.token })).status, 200);
    const rpc = await request(enabled.url, rpcPath, {
        method: 'POST',
        token: first.token,
        body: { jsonrpc: '2.0', id: 'lookup', method: 'tasks/get', params: { id: 'missing' } },
    });

    assert.equal(rpc.status, 200);
    const result = JSON.parse(rpc.text);
    assert.equal(result.id, 'lookup');
    assert.equal(result.error.code, -32001, 'an authenticated request reaches the HtP task facade');

    const revoked = await manage(runtime, 'DELETE', `${adminPath}/callers/${first.id}`);
    assert.equal(revoked.callers.find((caller) => caller.id === first.id).revoked, true);
    assert.equal((await request(enabled.url, cardPath, { token: first.token })).status, 401);
    assert.equal((await request(enabled.url, cardPath, { token: second.token })).status, 200);
    const unpublished = await manage(runtime, 'DELETE', `${adminPath}/publications/fixture`);
    assert.deepEqual(
        unpublished.publications.map((publication) => publication.id),
        ['other'],
    );
    assert.equal((await request(enabled.url, cardPath, { token: second.token })).status, 404);
    assert.equal((await request(enabled.url, otherCardPath, { token: second.token })).status, 200);
});

// Regression: decoded native prefixes and malformed escapes must fail closed before authentication/routing.
test('runtime blocks encoded native routes and malformed escapes but preserves valid escaped ordinary routes', async (t) => {
    const { runtime } = await fixture(t);
    const agents = await runtime.call('GET', '/api/agents');
    const agentIds = Object.keys(agents);
    assert.ok(agentIds.length > 0);
    const paths = [
        ...agentIds.flatMap((id) => [
            { method: 'POST', path: `/api/%612a/${id}` },
            { method: 'POST', path: `/api%2Fa2a/${id}` },
            { method: 'GET', path: `/api/%2Ewell-known/${id}/agent-card.json` },
            { method: 'GET', path: `/api%2F.well-known/${id}/agent-card.json` },
        ]),
        { method: 'GET', path: '/htp/%' },
        { method: 'GET', path: '/htp/%GG' },
        { method: 'GET', path: '/htp/%E0%A4' },
        { method: 'POST', path: '/api/a2a/%' },
    ];

    for (const { method, path } of paths) {
        assert.equal(
            (await request(runtime.baseUrl, path, { method })).status,
            404,
            `${method} ${path} unauthenticated`,
        );
        const authenticated = await runtime.call(method, path, method === 'POST' ? {} : undefined, { raw: true });
        assert.equal(authenticated.status, 404, `${method} ${path} authenticated`);
    }

    const ordinary = await runtime.call('GET', '/htp/a2a', undefined, { raw: true });
    const escaped = await runtime.call('GET', '/htp/%612a', undefined, { raw: true });
    assert.equal(ordinary.status, 200);
    assert.equal(escaped.status, 200);
    assert.deepEqual(escaped.body, ordinary.body);
    assert.equal((await request(runtime.baseUrl, '/htp/%612a')).status, 401);
});

// Regression: exercise publication binding through real WorkspaceManager execution, not injected session events.
test('bound publication executes its configured agent and returns a completed artifact through HTTP', async (t) => {
    const { runtime, workspacePath } = await fixture(t);
    await mkdir(join(workspacePath, '.github', 'agents'), { recursive: true });
    await writeFile(
        join(workspacePath, '.github', 'agents', 'reviewer.agent.md'),
        '---\nname: Reviewer\ndescription: A2A bound agent fixture\nmodel: mock/scripted\ntools: []\n---\nA2A_REVIEWER_CONTEXT_MARKER\n',
    );
    await publish(runtime, workspacePath);
    const published = await manage(runtime, 'POST', `${adminPath}/publications`, {
        id: 'fixture',
        workspacePath,
        name: 'Bound reviewer',
        internalAgentId: 'agent:reviewer',
    });

    assert.equal(published.publications[0].internalAgentId, 'agent:reviewer');
    const caller = await manage(runtime, 'POST', `${adminPath}/callers`, { name: 'Executor', agentIds: ['fixture'] });
    const enabled = await manage(runtime, 'PUT', adminPath, configuration);
    const rpc = async (method, params) => {
        const response = await request(enabled.url, rpcPath, {
            method: 'POST',
            token: caller.token,
            body: { jsonrpc: '2.0', id: 'execution', method, params },
        });

        assert.equal(response.status, 200);
        const envelope = JSON.parse(response.text);
        assert.equal(envelope.id, 'execution');
        assert.equal(envelope.error, undefined, JSON.stringify(envelope.error));

        return envelope.result;
    };
    let task = await rpc('message/send', {
        message: {
            kind: 'message',
            messageId: 'bound-execution',
            role: 'user',
            parts: [
                { kind: 'text', text: '[mock:prompt] Check "A2A_REVIEWER_CONTEXT_MARKER" and "A2A_ABSENT_MARKER".' },
            ],
        },
    });
    const taskId = task.id;
    assert.equal(typeof taskId, 'string');
    const deadline = Date.now() + 20000;

    while (['submitted', 'working'].includes(task.status.state) && Date.now() < deadline) {
        await delay(50);
        task = await rpc('tasks/get', { id: taskId });
    }

    assert.equal(task.id, taskId);
    assert.equal(task.status.state, 'completed', JSON.stringify(task.status));
    assert.deepEqual(task.artifacts, [
        {
            artifactId: `${taskId}-result`,
            parts: [
                {
                    kind: 'text',
                    text: 'The conversation context I received contains:\n\n- "A2A_REVIEWER_CONTEXT_MARKER": present\n- "A2A_ABSENT_MARKER": absent',
                },
            ],
        },
    ]);
    const sessions = await runtime.call('GET', `/htp/sessions?workspace=${encodeURIComponent(workspacePath)}`);
    assert.equal(sessions.length, 1, 'one A2A request creates one real HtP session');
    assert.equal(sessions[0].modeId, 'agent:reviewer');
    assert.equal(sessions[0].modelId, 'mock/scripted');
});
