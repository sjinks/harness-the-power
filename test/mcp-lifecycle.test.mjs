import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ReadableStream } from 'node:stream/web';
import { LibSQLStore } from '@mastra/libsql';
import { Mastra } from '@mastra/core/mastra';
import { Memory } from '@mastra/memory';
import { buildController } from '../dist/runtime/controller.js';
import { HookRuntime, HookSessions } from '../dist/runtime/hook-events.js';
import { McpManager } from '../dist/runtime/mcp.js';
import { createMcpSkillTools } from '../dist/runtime/mcp-skills.js';
import { MCP_SERVER_SOURCE } from './helpers/fixture.mjs';

const log = { warn() {} };

function config(name, options) {
    return { name, sourceFile: '/fixture/mcp-config.json', scope: 'user', tools: '*', enabled: true, ...options };
}

function status(manager, name) {
    return manager.statuses(undefined).find((server) => server.name === name)?.status;
}

function createManager(t, onAuthUrl = () => {}, callbackBase = 'http://127.0.0.1') {
    const tokenDir = mkdtempSync(join(tmpdir(), 'htp-mcp-oauth-'));
    const options = {
        tokenDir,
        oauthRedirectUrl: new URL('/oauth/callback', callbackBase).toString(),
        onAuthUrl,
        appVersion: '1.0.0',
    };
    const manager = new McpManager(options);
    t.after(async () => {
        await manager.disconnect(undefined);
        rmSync(tokenDir, { recursive: true, force: true });
    });

    return { manager, options };
}

const SKILL_URI = 'skill://fixture/greetings/SKILL.md';
const REFERENCE_URI = 'skill://fixture/greetings/references/examples.md';
const SKILL_TEXT = '---\nname: greetings\ndescription: Greet a visitor\n---\nRead the greeting examples.';
const REFERENCE_TEXT = 'Hello, visitor!';

function approvedRead(tool, input) {
    // Direct transport tests simulate the SDK resume context. The controller test exercises a real suspension.
    return tool.execute(input, { agent: { resumeData: 'Yes', suspendPayload: { target: input } } });
}

function skillServer(name, mode) {
    const manifest = {
        uri: SKILL_URI,
        frontmatter: { name: 'greetings', description: 'Greet a visitor' },
        resources:
            mode === 'dynamic'
                ? 'dynamic'
                : [
                      [SKILL_URI, SKILL_TEXT],
                      [REFERENCE_URI, REFERENCE_TEXT],
                  ].map(([uri, text]) => ({
                      uri,
                      size: Buffer.byteLength(text),
                      digest: `sha256:${createHash('sha256').update(text).digest('hex')}`,
                  })),
    };
    const source = `
        const readline = require('node:readline');
        const skill = ${JSON.stringify(manifest)};
        const mode = ${JSON.stringify(mode)};
        let skillGets = 0;
        if (mode === 'oversized') skill.resources[1].size = 131073;
        const contents = ${JSON.stringify({
            [SKILL_URI]: SKILL_TEXT,
            [REFERENCE_URI]: mode === 'corrupt' ? 'Hullo, visitor!' : REFERENCE_TEXT,
        })};
        const caching = { ttlMs: 0, cacheScope: 'private' };
        const description = {
            capabilities: { resources: {}, extensions: { 'io.modelcontextprotocol/skills': {} } },
            serverInfo: { name: 'fixture', version: '1.0.0' },
        };
        readline.createInterface({ input: process.stdin }).on('line', (line) => {
            const { id, method, params } = JSON.parse(line);
            if (id === undefined) return;
            let result;
            switch (method) {
                case 'initialize': result = { ...description, protocolVersion: params.protocolVersion }; break;
                case 'server/discover': result = description; break;
                case 'tools/list': result = { tools: [] }; break;
                case 'skills/list': result = { resultType: 'complete', skills: [skill], ...caching }; break;
                case 'skills/get': {
                    if (mode === 'changing' && ++skillGets === 2) skill.resources[1].size += 1;
                    result = { skill, ...caching };
                    break;
                }
                case 'resources/read': result = { contents: [{ uri: params.uri, text: contents[params.uri] }] }; break;
            }
            const payload = result ? { result } : { error: { code: -32601, message: 'Method not found' } };
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\\n');
        });
    `;

    return config(name, { transport: 'stdio', command: process.execPath, args: ['-e', source] });
}

test('MCP status publishes skill metadata on connection and clears it on stop', { timeout: 10_000 }, async (t) => {
    const { manager } = createManager(t);
    const catalog = Promise.withResolvers();
    const unsubscribe = manager.onStatus((workspacePath, servers) => {
        const docs = servers.find(({ name }) => name === 'docs');

        if (workspacePath === undefined && docs?.skills?.length) {
            catalog.resolve(docs);
        }
    });

    t.after(unsubscribe);
    await manager.connect(undefined, [skillServer('docs', 'dynamic')], log);
    const docs = await catalog.promise;
    assert.equal(docs.status, 'connected');
    assert.deepEqual(docs.skills, [
        { uri: SKILL_URI, name: 'greetings', description: 'Greet a visitor', verifiable: false },
    ]);
    const inventories = [];
    const unsubscribeTools = manager.onToolsChanged((path) => inventories.push(manager.skillServersOf(path).length));
    t.after(unsubscribeTools);
    await manager.stop(undefined, 'docs');
    assert.equal(manager.statuses(undefined)[0].skills, undefined);
    assert.deepEqual(inventories, [0]);
});

test('MCP skills from a tool-free server return verified instructions and references with their origin', async (t) => {
    const { manager } = createManager(t);
    await manager.connect(undefined, [skillServer('docs')], log);
    const { mcp_skills_discover: discover, mcp_skill_read: read } = createMcpSkillTools(() =>
        manager.skillServersOf(undefined),
    );
    const { skills } = await discover.execute({});
    assert.deepEqual(
        skills.map(({ server, uri, name, description }) => ({ server, uri, name, description })),
        [{ server: 'docs', uri: SKILL_URI, name: 'greetings', description: 'Greet a visitor' }],
    );
    const { server, uri, version } = skills[0];
    const input = { server, uri, version };
    const preflight = { agent: { suspend: () => assert.fail('Ineligible skill reads must not prompt') } };
    assert.match(
        (await read.execute({ ...input, version: '0'.repeat(64) }, preflight)).error,
        /version is unavailable/u,
    );
    assert.match(
        (await read.execute({ ...input, fileUri: 'skill://fixture/greetings/unlisted.md' }, preflight)).error,
        /Request a listed skill file/u,
    );
    assert.deepEqual(await read.execute(input), { error: 'Reading an MCP skill requires interactive user approval.' });
    assert.deepEqual(
        await read.execute(
            { ...input, fileUri: REFERENCE_URI },
            { agent: { resumeData: 'Yes', suspendPayload: { target: input } } },
        ),
        { error: 'The requested MCP skill read was not approved.' },
    );
    assert.deepEqual(await approvedRead(read, input), {
        server: 'docs',
        skillUri: SKILL_URI,
        fileUri: SKILL_URI,
        content: 'Read the greeting examples.',
        files: [REFERENCE_URI],
    });
    assert.deepEqual(await approvedRead(read, { ...input, fileUri: REFERENCE_URI }), {
        server: 'docs',
        skillUri: SKILL_URI,
        fileUri: REFERENCE_URI,
        content: REFERENCE_TEXT,
    });
    await manager.stop(undefined, 'docs');
    assert.deepEqual(await approvedRead(read, input), {
        error: 'The named MCP server is disconnected or unavailable in this workspace.',
    });
    await manager.start(undefined, 'docs', log);
    assert.deepEqual(await approvedRead(read, input), {
        error: 'The skill version is unavailable. Discover the current version and request approval again.',
    });
});

test('the controller pauses an MCP skill read even when the session allows the tool', async (t) => {
    const { manager } = createManager(t);
    await manager.connect(undefined, [skillServer('docs')], log);
    const servers = () => manager.skillServersOf(undefined);
    const { skills } = await createMcpSkillTools(servers).mcp_skills_discover.execute({});
    const { server, uri, version } = skills[0];
    const input = { server, uri, version };
    const storage = new LibSQLStore({ id: 'mcp-skills', url: 'file::memory:' });
    const memory = new Memory({ storage, options: { semanticRecall: false } });
    let followUpPrompt;
    const gateway = {
        id: 'mock',
        name: 'MCP skills fixture',
        handlesModel: (id) => id === 'mock/skills',
        getApiKey: async () => 'fixture',
        fetchProviders: async () => ({}),
        buildUrl: () => undefined,
        resolveLanguageModel: () => ({
            specificationVersion: 'v2',
            provider: 'mock',
            modelId: 'skills',
            supportedUrls: {},
            doStream: async ({ prompt }) => {
                const followUp = prompt.some(({ role }) => role === 'tool');

                if (followUp) {
                    followUpPrompt = prompt;
                }

                const parts = [
                    { type: 'stream-start', warnings: [] },
                    ...(!followUp
                        ? [
                              {
                                  type: 'tool-call',
                                  toolCallId: 'read-skill',
                                  toolName: 'mcp_skill_read',
                                  input: JSON.stringify(input),
                              },
                          ]
                        : []),
                    {
                        type: 'finish',
                        finishReason: followUp ? 'stop' : 'tool-calls',
                        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                    },
                ];

                return {
                    stream: new ReadableStream({
                        start(stream) {
                            for (const part of parts) stream.enqueue(part);
                            stream.close();
                        },
                    }),
                };
            },
        }),
    };
    const hooks = new HookRuntime({
        set: { always: [], workspace: [] },
        agentHooks: new Map(),
        agents: new Map(),
        root: tmpdir(),
        trusted: true,
        sessions: new HookSessions(),
    });
    const built = buildController({
        controllerId: 'mcp-skills',
        workspaceName: 'MCP skills fixture',
        storage,
        gitCoAuthor: () => '',
        systemPrompt: () => null,
        externalFolders: () => [],
        customizations: {
            agents: [],
            skills: [],
            instructions: { always: [], nested: [], matching: [], manual: [], files: [] },
        },
        mcpTools: {},
        mcpSkillServers: servers,
        memory: { forModel: () => memory },
        agentMemory: { tools: () => ({}) },
        appVersion: 'fixture',
        defaultPermissions: { tools: { mcp_skill_read: 'allow' }, categories: {} },
        gateways: [gateway],
        includeDefaultGateways: false,
        modelUseCount: { counts: {}, track() {} },
        hooks,
        lspSearchPaths: [],
        resolveAgentModel: () => undefined,
        codeMode: () => false,
        log,
    });
    const mastra = new Mastra({
        storage,
        gateways: [gateway],
        agents: { worker: built.agent },
        agentControllers: { controller: built.controller },
    });

    t.after(async () => {
        await built.controller.destroy();
        await mastra.shutdown();
    });
    built.setDefaultModel('mock/skills');
    await built.controller.init();
    const session = await built.controller.createSession({ id: 'skills', threadId: 'skills' });
    const events = [];
    const unsubscribe = session.subscribe((event) => events.push(event));
    t.after(unsubscribe);
    await session.sendMessage({ content: 'Use the greetings skill from docs.', untilIdle: true });
    const approval = events.find(({ type }) => type === 'tool_suspended');
    assert.equal(approval?.toolName, 'mcp_skill_read');
    assert.deepEqual(approval.suspendPayload.target, { ...input, fileUri: undefined });
    assert.equal(followUpPrompt, undefined);
    await session.respondToToolSuspension({ toolCallId: approval.toolCallId, resumeData: 'Yes', untilIdle: true });
    assert.match(JSON.stringify(followUpPrompt), /Read the greeting examples\./u);
});

test('MCP skill reads reject oversized entries before approval and changed manifests after approval', async (t) => {
    const { manager } = createManager(t);
    await manager.connect(undefined, [skillServer('large', 'oversized'), skillServer('changing', 'changing')], log);
    const { mcp_skills_discover: discover, mcp_skill_read: read } = createMcpSkillTools(() =>
        manager.skillServersOf(undefined),
    );
    const { skills } = await discover.execute({});
    const large = { server: 'large', uri: SKILL_URI, version: skills[0].version, fileUri: REFERENCE_URI };
    const changing = { server: 'changing', uri: SKILL_URI, version: skills[1].version };
    assert.match(
        (await read.execute(large, { agent: { suspend: () => assert.fail('Oversized files must not prompt') } })).error,
        /at most 128 KiB/u,
    );
    let suspension;
    await read.execute(changing, {
        agent: {
            suspend: (payload) => {
                suspension = payload;
            },
        },
    });
    assert.deepEqual(suspension.target, { ...changing, fileUri: undefined });
    assert.match(
        (await read.execute(changing, { agent: { resumeData: 'Yes', suspendPayload: suspension } })).error,
        /version is unavailable/u,
    );
});

test('MCP skills keep identical URIs distinct across servers and withhold corrupt or unverified content', async (t) => {
    const { manager } = createManager(t);
    await manager.connect(undefined, [skillServer('docs', 'corrupt'), skillServer('other', 'dynamic')], log);
    const { mcp_skills_discover: discover, mcp_skill_read: read } = createMcpSkillTools(() =>
        manager.skillServersOf(undefined),
    );
    const { skills } = await discover.execute({});
    assert.deepEqual(
        skills.map(({ server, uri }) => [server, uri]),
        [
            ['docs', SKILL_URI],
            ['other', SKILL_URI],
        ],
    );
    const lookup = await discover.execute({ server: 'docs', uri: SKILL_URI });
    assert.deepEqual(lookup.skills, [skills[0]]);
    const { version } = skills[0];
    assert.equal(skills[1].version, undefined);
    assert.deepEqual(await approvedRead(read, { server: 'docs', uri: SKILL_URI, version, fileUri: REFERENCE_URI }), {
        error: 'The remote skill file could not be verified or read.',
    });
    assert.deepEqual(await approvedRead(read, { server: 'other', uri: SKILL_URI, version }), {
        error: 'The skill version is unavailable. Discover the current version and request approval again.',
    });
});

async function mockOAuthServer(t) {
    let registration;
    let authorization;
    let activeToken = 'local-fixture-token';
    let refreshes = 0;
    const server = createServer((request, response) => {
        void handle(request, response).catch(() => response.writeHead(500).end());
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
        server.closeAllConnections();

        return new Promise((resolve) => server.close(resolve));
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const serverUrl = `${origin}/mcp`;

    const json = (response, body, statusCode = 200) =>
        response.writeHead(statusCode, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));

    async function handle(request, response) {
        const url = new URL(request.url, origin);

        if (url.pathname === '/resource-metadata') {
            return json(response, { resource: serverUrl, authorization_servers: [origin] });
        }

        if (url.pathname === '/.well-known/oauth-authorization-server') {
            return json(response, {
                issuer: origin,
                authorization_endpoint: `${origin}/authorize`,
                token_endpoint: `${origin}/token`,
                registration_endpoint: `${origin}/register`,
                response_types_supported: ['code'],
                code_challenge_methods_supported: ['S256'],
                token_endpoint_auth_methods_supported: ['none'],
                authorization_response_iss_parameter_supported: true,
            });
        }

        if (url.pathname === '/authorize') {
            authorization = url.searchParams;
            const redirect = new URL(authorization.get('redirect_uri'));
            redirect.searchParams.set('code', 'test-code');
            redirect.searchParams.set('state', authorization.get('state'));
            redirect.searchParams.set('iss', origin);

            return response.writeHead(302, { Location: redirect.toString() }).end();
        }

        if (url.pathname === '/mcp' && request.headers.authorization !== `Bearer ${activeToken}`) {
            return response
                .writeHead(401, {
                    'WWW-Authenticate': `Bearer resource_metadata="${origin}/resource-metadata", scope="tools:read"`,
                })
                .end();
        }

        if (request.method !== 'POST') {
            return response.writeHead(405).end();
        }

        let body = '';

        for await (const chunk of request) {
            body += chunk;
        }

        if (url.pathname === '/register') {
            registration = JSON.parse(body);

            if (registration.token_endpoint_auth_method !== 'none' || registration.scope !== 'tools:read') {
                return json(response, { error: 'invalid_client_metadata' }, 400);
            }

            return json(response, { ...registration, client_id: 'local-fixture-client' }, 201);
        }

        if (url.pathname === '/token') {
            const params = new URLSearchParams(body);

            if (params.get('grant_type') === 'refresh_token') {
                refreshes += 1;

                if (
                    refreshes !== 1 ||
                    params.get('refresh_token') !== 'local-fixture-refresh' ||
                    params.get('client_id') !== 'local-fixture-client'
                ) {
                    return json(response, { error: 'invalid_grant' }, 400);
                }

                activeToken = 'local-fixture-renewed';

                return json(response, {
                    access_token: activeToken,
                    refresh_token: 'renewed-refresh',
                    token_type: 'Bearer',
                });
            }

            const challenge = createHash('sha256')
                .update(params.get('code_verifier') ?? '')
                .digest('base64url');

            if (
                params.get('grant_type') !== 'authorization_code' ||
                params.get('client_id') !== 'local-fixture-client' ||
                params.get('redirect_uri') !== registration.redirect_uris[0] ||
                params.get('resource') !== serverUrl ||
                params.get('code') !== 'test-code' ||
                authorization.get('code_challenge_method') !== 'S256' ||
                authorization.get('code_challenge') !== challenge
            ) {
                return json(response, { error: 'invalid_grant' }, 400);
            }

            return json(response, {
                access_token: activeToken,
                refresh_token: 'local-fixture-refresh',
                token_type: 'Bearer',
            });
        }

        if (url.pathname !== '/mcp') {
            return response.writeHead(404).end();
        }

        const message = JSON.parse(body);

        if (message.id === undefined) {
            return response.writeHead(202).end();
        }

        const rpc = { jsonrpc: '2.0', id: message.id };

        if (message.method === 'initialize') {
            return json(response, {
                ...rpc,
                result: {
                    protocolVersion: message.params.protocolVersion,
                    capabilities: { tools: {} },
                    serverInfo: { name: 'fixture', version: '1.0.0' },
                },
            });
        }

        if (message.method === 'tools/list') {
            return json(response, { ...rpc, result: { tools: [{ name: 'hello', inputSchema: { type: 'object' } }] } });
        }

        return json(response, { ...rpc, error: { code: -32601, message: 'Method not found' } });
    }

    return {
        url: serverUrl,
        expire() {
            activeToken = 'no-active-token';
        },
        refreshes: () => refreshes,
    };
}

test(
    'global MCP sign-in reconnects other workspaces and restores tools after restart',
    { timeout: 15_000 },
    async (t) => {
        const { url } = await mockOAuthServer(t);
        const browser = Promise.withResolvers();
        const { manager, options } = createManager(t, browser.resolve, url);
        const configs = [config('protected', { transport: 'http', url })];
        const workspace = '/fixture/first-project';
        await manager.connect(undefined, configs, log);
        await manager.connect(workspace, configs, log);
        assert.equal(status(manager, 'protected'), 'needs-auth');
        assert.equal(manager.toolNames(undefined).size, 0);

        const authenticating = manager.authenticate(workspace, 'protected', log);
        const signInUrl = await Promise.race([
            browser.promise,
            authenticating.then(() => assert.fail(manager.statuses(undefined)[0].error)),
        ]);
        const redirect = new URL(new URL(signInUrl).searchParams.get('redirect_uri'));
        redirect.searchParams.set('code', 'test-code');
        redirect.searchParams.set('state', 'incorrect-state');
        assert.equal((await fetch(redirect)).status, 400);
        assert.equal((await fetch(signInUrl)).status, 200);
        await authenticating;
        assert.deepEqual([...manager.toolNames(workspace)], ['protected_hello']);
        assert.deepEqual([...manager.toolNames(undefined)], ['protected_hello'], manager.statuses(undefined)[0].error);

        await manager.disconnect(workspace);
        await manager.disconnect(undefined);
        const reopened = new McpManager(options);
        t.after(() => reopened.disconnect(undefined));
        await reopened.connect(undefined, configs, log);
        assert.equal(status(reopened, 'protected'), 'connected');
        assert.deepEqual([...reopened.toolNames(undefined)], ['protected_hello']);
    },
);

test(
    'global MCP migrates legacy credentials and refreshes once across simultaneous workspace connections',
    { timeout: 15_000 },
    async (t) => {
        const provider = await mockOAuthServer(t);
        const browser = Promise.withResolvers();
        const { manager, options } = createManager(t, browser.resolve, provider.url);
        const configs = [config('protected', { transport: 'http', url: provider.url })];
        await manager.connect(undefined, configs, log);
        const authenticating = manager.authenticate(undefined, 'protected', log);
        const signInUrl = await Promise.race([
            browser.promise,
            authenticating.then(() => assert.fail(manager.statuses(undefined)[0].error)),
        ]);

        assert.equal((await fetch(signInUrl)).status, 200);
        await authenticating;
        await manager.disconnect(undefined);

        const oldWorkspace = '/fixture/old-project';
        const credentialFile = (scope) =>
            join(
                options.tokenDir,
                createHash('sha256')
                    .update(JSON.stringify([scope, 'protected', provider.url, null, null]))
                    .digest('hex') + '.json',
            );

        renameSync(credentialFile(undefined), credentialFile(oldWorkspace));
        provider.expire();

        const reopened = new McpManager({
            ...options,
            legacyWorkspacePaths: () => [oldWorkspace],
            onAuthUrl: () => assert.fail('Refreshing saved OAuth credentials should not request browser sign-in'),
        });
        const newWorkspace = '/fixture/new-project';
        const localWorkspace = '/fixture/local-override';
        t.after(() => Promise.all([undefined, newWorkspace, localWorkspace].map((path) => reopened.disconnect(path))));
        await Promise.all([undefined, newWorkspace].map((path) => reopened.connect(path, configs, log)));
        assert.deepEqual([...reopened.toolNames(undefined)], ['protected_hello']);
        assert.deepEqual([...reopened.toolNames(newWorkspace)], ['protected_hello']);
        assert.equal(provider.refreshes(), 1);
        assert.ok(existsSync(credentialFile(oldWorkspace)));
        assert.ok(existsSync(credentialFile(undefined)));

        await reopened.connect(localWorkspace, [{ ...configs[0], scope: 'workspace' }], log);
        assert.equal(reopened.statuses(localWorkspace)[0].status, 'needs-auth');
        assert.equal(reopened.toolNames(localWorkspace).size, 0);
    },
);

test(
    'Stop cancels a pending OAuth callback and Start makes sign-in available again',
    { timeout: 15_000 },
    async (t) => {
        const { url } = await mockOAuthServer(t);
        const browser = Promise.withResolvers();
        const { manager } = createManager(t, browser.resolve, url);
        await manager.connect(undefined, [config('protected', { transport: 'http', url })], log);

        const authenticating = manager.authenticate(undefined, 'protected', log);
        const signInUrl = await Promise.race([
            browser.promise,
            authenticating.then(() => assert.fail(manager.statuses(undefined)[0].error)),
        ]);

        await manager.stop(undefined, 'protected');
        await authenticating;
        await assert.rejects(fetch(new URL(signInUrl).searchParams.get('redirect_uri')), { name: 'TypeError' });
        assert.equal(status(manager, 'protected'), 'stopped');
        assert.equal(manager.toolNames(undefined).size, 0);

        await manager.start(undefined, 'protected', log);
        assert.equal(status(manager, 'protected'), 'needs-auth');
    },
);

test(
    'Start and Stop change one stdio server, respect disabled entries, and survive a rescan',
    { timeout: 15_000 },
    async (t) => {
        const { manager } = createManager(t);
        const stdio = { transport: 'stdio', command: process.execPath, args: ['-e', MCP_SERVER_SOURCE] };
        const configs = [
            config('first', stdio),
            config('second', stdio),
            config('disabled', { ...stdio, enabled: false }),
        ];

        await manager.connect(undefined, configs, log);
        assert.deepEqual([...manager.toolNames(undefined)], ['first_hello', 'second_hello']);
        const previousTool = manager.toolsOf(undefined).first_hello;
        await manager.stop(undefined, 'first');
        await assert.rejects(previousTool.execute({ name: 'test' }), /MCP server "first" is disconnected/);
        await manager.connect(
            undefined,
            configs.map((entry) => ({ ...entry })),
            log,
        );
        assert.equal(status(manager, 'first'), 'stopped');
        assert.equal(status(manager, 'second'), 'connected');
        assert.deepEqual([...manager.toolNames(undefined)], ['second_hello']);

        await assert.rejects(manager.start(undefined, 'disabled', log), { status: 409 });
        await manager.start(undefined, 'first', log);
        assert.deepEqual([...manager.toolNames(undefined)], ['first_hello', 'second_hello']);
    },
);
