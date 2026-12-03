import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { McpManager } from '../dist/runtime/mcp.js';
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
