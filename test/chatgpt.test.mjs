import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ModelRouterLanguageModel } from '@mastra/core/llm';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { ChatGptAccounts } from '../dist/electron/chatgpt-accounts.js';
import { authorizeChatGpt } from '../dist/electron/chatgpt-oauth.js';
import { ChatGptGateway } from '../dist/runtime/gateways/chatgpt.js';

const { Headers, Response } = globalThis;
const ISSUER = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const CLIENT_ID = 'oaiapp_test';
const ACCOUNT_ID = '21319cfc-03d1-4ad4-a993-e52b84cc27d7';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const keyPair = await generateKeyPair('RS256');
const verificationKey = { ...(await exportJWK(keyPair.publicKey)), kid: 'test-key', alg: 'RS256' };

for (const matchesNonce of [true, false]) {
    test(`ChatGPT callback ${matchesNonce ? 'saves the verified registration' : 'rejects a signed ID token with the wrong nonce'}`, async (context) => {
        const loopbackFetch = fetch;
        let authorization;
        let callback;
        let exchanged = false;
        let saved;
        context.mock.method(globalThis, 'fetch', async (url, init) => {
            if (url === `${ISSUER}/.well-known/jwks.json`) {
                return Response.json({ keys: [verificationKey] });
            }

            assert.equal(url, `${ISSUER}/api/accounts/oauth/token`);
            const nonce = matchesNonce ? authorization.searchParams.get('nonce') : 'incorrect-nonce';
            const params = init.body;
            assert.equal(params.get('grant_type'), 'authorization_code');
            assert.equal(params.get('client_id'), CLIENT_ID);
            assert.equal(params.get('redirect_uri'), authorization.searchParams.get('redirect_uri'));
            assert.equal(params.get('resource'), RESOURCE);
            assert.equal(
                createHash('sha256').update(params.get('code_verifier')).digest('base64url'),
                authorization.searchParams.get('code_challenge'),
            );
            exchanged = true;
            const idToken = await new SignJWT({ nonce, email: 'account@example.test' })
                .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
                .setIssuer(ISSUER)
                .setAudience(CLIENT_ID)
                .setSubject('test-subject')
                .setIssuedAt()
                .setExpirationTime('5m')
                .sign(keyPair.privateKey);

            return Response.json({
                token_type: 'Bearer',
                access_token: 'synthetic-access',
                refresh_token: 'synthetic-refresh',
                expires_in: 3600,
                scope: PLAN_SCOPE,
                id_token: idToken,
            });
        });

        const signIn = authorizeChatGpt({
            hostId: `urn:uuid:${ACCOUNT_ID}`,
            signal: AbortSignal.timeout(5_000),
            async openBrowser(url) {
                authorization = new URL(url);
                assert.equal(authorization.searchParams.get('client_id'), 'dynamic_agent_client');
                assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
                const redirect = new URL(authorization.searchParams.get('redirect_uri'));
                assert.equal(redirect.hostname, '127.0.0.1');
                redirect.searchParams.set('code', 'synthetic-code');
                redirect.searchParams.set('client_id', CLIENT_ID);
                redirect.searchParams.set('state', 'wrong-state');
                const rejected = await loopbackFetch(redirect);
                assert.equal(rejected.status, 400);
                assert.equal(exchanged, false, 'an unrelated callback must not consume the flow');
                redirect.searchParams.set('state', authorization.searchParams.get('state'));
                // This promise resolves when verification and persistence are done.
                callback = loopbackFetch(redirect);
            },
            async save(value) {
                saved = value;
            },
        });

        if (matchesNonce) {
            await signIn;
            assert.equal((await callback).status, 200);
            assert.equal(saved.clientId, CLIENT_ID);
            assert.equal(saved.subject, 'test-subject');
            assert.deepEqual(saved.tokens.scopes, [PLAN_SCOPE]);
        } else {
            await assert.rejects(signIn, /did not match the requested account/u);
            assert.equal((await callback).status, 400);
            assert.equal(saved, undefined);
        }
    });
}

test('concurrent ChatGPT requests share a single refresh and persist the replacement token', async (context) => {
    const directory = await mkdtemp(join(tmpdir(), 'htp-chatgpt-test-'));
    context.after(() => rm(directory, { force: true, recursive: true }));
    const path = join(directory, 'accounts.enc');
    // Stand in for Electron safeStorage. The fixture uses synthetic tokens and exercises real atomic file replacement.
    const storage = {
        isAvailable: async () => true,
        encrypt: async (text) => Buffer.from(text),
        decrypt: async (data) => ({ result: data.toString(), shouldReEncrypt: false }),
    };

    await writeFile(
        path,
        JSON.stringify({
            hostId: `urn:uuid:${ACCOUNT_ID}`,
            activeId: ACCOUNT_ID,
            accounts: [
                {
                    id: ACCOUNT_ID,
                    clientId: CLIENT_ID,
                    subject: 'test-subject',
                    planSeen: true,
                    tokens: {
                        accessToken: 'expired',
                        refreshToken: 'old-refresh',
                        idToken: 'synthetic-id',
                        expiresAt: 0,
                        scopes: [PLAN_SCOPE],
                    },
                },
            ],
        }),
    );
    let exchanges = 0;
    context.mock.method(globalThis, 'fetch', async (url, init) => {
        assert.equal(url, `${ISSUER}/api/accounts/oauth/token`);
        assert.equal(init.body.get('refresh_token'), 'old-refresh');
        assert.equal(init.body.get('client_id'), CLIENT_ID);
        assert.equal(init.body.has('scope'), false);
        exchanges += 1;

        return Response.json({
            token_type: 'Bearer',
            access_token: 'renewed',
            refresh_token: 'new-refresh',
            expires_in: 3600,
        });
    });
    const openBrowser = async () => assert.fail('a token refresh should not open a browser');
    const accounts = new ChatGptAccounts(path, storage, openBrowser, () => undefined);
    const expected = { accountId: ACCOUNT_ID, accessToken: 'renewed' };
    assert.deepEqual(await Promise.all([accounts.access(), accounts.access()]), [expected, expected]);
    const reopened = new ChatGptAccounts(path, storage, openBrowser, () => undefined);
    assert.deepEqual(await reopened.access(), expected);
    const persisted = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(persisted.accounts[0].tokens.refreshToken, 'new-refresh');
    assert.equal(exchanges, 1, 'rotating OAuth refresh tokens must not be spent concurrently or after restart');
});

test('the ChatGPT catalog exposes visible slugs and display names for the active account', async (context) => {
    context.mock.method(globalThis, 'fetch', async (url, init) => {
        assert.equal(url, `${RESOURCE}/models`);
        assert.equal(new Headers(init.headers).get('authorization'), 'Bearer synthetic-access');

        return Response.json({
            models: [
                { slug: 'agent-model', display_name: 'Agent Model', visibility: 'list' },
                { slug: 'hidden-model', display_name: 'Hidden Model', visibility: 'hidden' },
            ],
        });
    });
    const gateway = new ChatGptGateway(async () => ({ accountId: ACCOUNT_ID, accessToken: 'synthetic-access' }));
    assert.deepEqual((await gateway.fetchProviders()).chatgpt.models, ['agent-model']);
    assert.equal(gateway.displayName('chatgpt/agent-model'), 'Agent Model');
    assert.equal(gateway.displayName('chatgpt/hidden-model'), undefined);
    assert.equal(await gateway.getApiKey(), ACCOUNT_ID);
});

test('ChatGPT inference sends a stateless streaming Responses request with namespaced local tools', async (context) => {
    let request;
    let requestHeaders;
    context.mock.method(globalThis, 'fetch', async (url, init) => {
        assert.equal(url, `${RESOURCE}/responses`);
        assert.equal(new Headers(init.headers).get('authorization'), 'Bearer fresh-access');
        request = JSON.parse(init.body);
        requestHeaders = new Headers(init.headers);
        const events = [
            { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_test' } },
            {
                type: 'response.reasoning_summary_text.delta',
                item_id: 'rs_test',
                output_index: 0,
                summary_index: 0,
                delta: 'A brief greeting fits.',
            },
            { type: 'response.output_item.added', output_index: 1, item: { type: 'message', id: 'msg_test' } },
            { type: 'response.output_text.delta', item_id: 'msg_test', output_index: 1, delta: 'Hello.' },
            { type: 'response.completed', response: {} },
        ];

        return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
            headers: { 'Content-Type': 'text/event-stream' },
        });
    });
    const gateway = new ChatGptGateway(async () => ({ accountId: ACCOUNT_ID, accessToken: 'fresh-access' }));
    const model = new ModelRouterLanguageModel('chatgpt/gpt-6.2-sol', [gateway]);
    const { stream } = await model.doStream({
        prompt: [
            { role: 'system', content: 'Be helpful.' },
            { role: 'user', content: [{ type: 'text', text: 'Say hello.' }] },
        ],
        maxOutputTokens: 20,
        temperature: 0.2,
        headers: { 'SESSION-ID': 'stale-one', 'Session-Id': 'stale-two' },
        providerOptions: {
            openai: { store: true, metadata: { test: 'ignored' }, previousResponseId: 'prior-response' },
            htp: { chatGptSessionId: 'a'.repeat(64), daybreakBlue: true },
        },
        tools: [{ type: 'function', name: 'read_file', inputSchema: { type: 'object', properties: {} } }],
    });
    const parts = await Array.fromAsync(stream);
    assert.equal(parts.find((part) => part.type === 'reasoning-delta')?.delta, 'A brief greeting fits.');
    assert.equal(parts.find((part) => part.type === 'text-delta')?.delta, 'Hello.');
    assert.equal(parts.at(-1)?.type, 'finish');
    assert.equal(request.model, 'gpt-6.2-sol');
    assert.deepEqual(request.reasoning, { summary: 'auto' });
    assert.equal(request.stream, true);
    assert.equal(request.store, false);
    assert.deepEqual(request.access_programs, { cyber: 'daybreak_blue' });
    assert.equal(requestHeaders.get('session-id'), 'a'.repeat(64));
    assert.equal(requestHeaders.get('session_id'), null);
    assert.equal(requestHeaders.has('x-htp-daybreak-blue'), false, 'the private Daybreak marker is consumed');
    assert.deepEqual(
        request.input.map((item) => item.role),
        ['developer', 'user'],
    );
    assert.deepEqual(
        request.tools.map((tool) => [tool.type, tool.tools.map(({ name }) => name)]),
        [['namespace', ['read_file']]],
    );

    for (const field of [
        'max_output_tokens',
        'temperature',
        'metadata',
        'previous_response_id',
        'session_id',
        'session-id',
        'chatGptSessionId',
        'htp',
        'daybreakBlue',
    ]) {
        assert.equal(Object.hasOwn(request, field), false, `${field} is unsupported for ChatGPT plan usage`);
    }
});

test('a model resolved for a different ChatGPT account cannot send a request', async (context) => {
    context.mock.method(globalThis, 'fetch', async () => assert.fail('a stale model must never send a request'));
    const gateway = new ChatGptGateway(async () => ({
        accountId: 'different-account',
        accessToken: 'synthetic-access',
    }));
    const model = gateway.resolveLanguageModel({ apiKey: ACCOUNT_ID, modelId: 'gpt-6.1-sol' });
    await assert.rejects(
        model.doStream({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello.' }] }] }),
        /account changed or signed out/u,
    );
});
