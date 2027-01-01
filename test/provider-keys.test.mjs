import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ProviderKeys } from '../dist/electron/provider-keys.js';
import { startRuntime } from '../dist/runtime/runtime.js';
import { WorkspaceManager } from '../dist/runtime/workspaces.js';

const { Headers, Response } = globalThis;

test('provider keys are stored through secure storage and restored without returning their values to Settings', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'htp-provider-vault-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'provider-keys.enc');
    // Stand in for the OS cipher. Only the injected storage adapter can translate these opaque bytes.
    const ciphertexts = new Map();
    let available = false;
    const storage = {
        isAvailable: async () => available,
        encrypt: async (text) => {
            const id = `ciphertext-${ciphertexts.size}`;
            ciphertexts.set(id, text);

            return Buffer.from(id);
        },
        decrypt: async (data) => ({ result: ciphertexts.get(data.toString()), shouldReEncrypt: false }),
    };
    const changes = [];
    const vault = new ProviderKeys(path, storage, (keys) => changes.push(keys));
    assert.deepEqual(await vault.status(), { available: false, savedProviders: [] });
    await assert.rejects(vault.update('openai', 'fixture-secret'), /storage is unavailable/);
    await assert.rejects(stat(path), { code: 'ENOENT' });

    available = true;
    await Promise.all([vault.update('openai', 'fixture-secure'), vault.update('anthropic', 'fixture-anthropic')]);
    assert.deepEqual(await vault.status(), { available: true, savedProviders: ['anthropic', 'openai'] });
    assert.equal(await readFile(path, 'utf8'), 'ciphertext-1');

    if (process.platform !== 'win32') {
        assert.equal((await stat(path)).mode & 0o777, 0o600);
    }

    const reopened = new ProviderKeys(path, storage, (keys) => changes.push(keys));
    await reopened.restore();
    assert.deepEqual(changes.at(-1), { openai: 'fixture-secure', anthropic: 'fixture-anthropic' });
    assert.deepEqual(await reopened.update('openai', null), { available: true, savedProviders: ['anthropic'] });
    assert.deepEqual(changes.at(-1), { anthropic: 'fixture-anthropic' });
});

test('saved API keys use the published endpoint and removal restores dotenv routing', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'htp-provider-requests-'));
    const names = ['COPILOT_HOME', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OLLAMA_HOST', 'MASTRA_GATEWAY_API_KEY'];
    const original = names.map((name) => process.env[name]);
    let runtime;
    let session;
    const unexpected = [];
    t.after(async () => {
        await runtime?.services.workspaces
            .quick()
            ?.built.controller.deleteSession({ sessionId: session?.thread.getId() ?? '' });
        await runtime?.shutdown();
        await rm(dir, { recursive: true, force: true });

        for (const [index, name] of names.entries()) {
            if (original[index] === undefined) {
                delete process.env[name];
            } else {
                process.env[name] = original[index];
            }
        }

        // Discovery can catch fetch errors; fail on any attempted unexpected request after teardown as well.
        assert.deepEqual(unexpected, [], 'Unexpected provider fixture requests');
    });
    process.env.COPILOT_HOME = dir;
    process.env.OLLAMA_HOST = 'http://127.0.0.1:1';
    delete process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_BASE_URL;
    // A credential enables the SDK's default Mastra gateway, including v2 model discovery.
    delete process.env.MASTRA_GATEWAY_API_KEY;
    await writeFile(
        join(dir, '.env'),
        'OPENAI_API_KEY=fixture-dotenv\nOPENAI_BASE_URL=https://proxy.example.test/v1\n',
    );

    let saved = 'fixture-saved';
    const outbound = [];
    const fetchLoopback = fetch;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        const target = new URL(typeof url === 'string' || url instanceof URL ? url : url.url);

        if (target.origin === runtime?.url) {
            return fetchLoopback(url, { ...init, redirect: 'error' });
        }

        if (target.href === 'http://127.0.0.1:1/api/tags') {
            return Response.json({ models: [] });
        }

        if (target.href === 'https://models.dev/api.json') {
            return Response.json({
                openai: { env: ['OPENAI_API_KEY'], npm: '@ai-sdk/openai', models: { 'gpt-5': {} } },
            });
        }

        if (target.href === 'https://vireonix.ai/v1/models') {
            return Response.json({ object: 'list', data: [{ id: 'fixture-model', object: 'model' }] });
        }

        if (target.href === 'https://api.netlify.com/api/v1/ai-gateway/providers') {
            return Response.json({ providers: {} });
        }

        if (
            target.href === 'https://api.openai.com/v1/responses' ||
            target.href === 'https://proxy.example.test/v1/responses'
        ) {
            outbound.push({
                prompt: JSON.stringify(JSON.parse(init.body).input?.at(-1)?.content),
                url: target.href,
                key: new Headers(init.headers).get('authorization'),
                marker: new Headers(init.headers).get('x-htp-saved-provider-key'),
            });

            return new Response(
                [
                    { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'fixture' } },
                    { type: 'response.output_text.delta', output_index: 0, item_id: 'fixture', delta: 'Hello.' },
                    { type: 'response.completed', response: {} },
                ]
                    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
                    .join(''),
                { headers: { 'Content-Type': 'text/event-stream' } },
            );
        }

        const destination = target.origin + target.pathname;
        unexpected.push(destination);

        throw new Error(`Unexpected provider fixture request: ${destination}`);
    });
    runtime = await startRuntime({
        token: 'fixture-token',
        dataDir: dir,
        appRoot: dir,
        rendererOrigin: 'http://localhost',
        providerApiKey: (provider) => (provider === 'openai' ? saved : undefined),
        testProviderCatalogEnabled: false,
    });
    const call = (route, body) =>
        fetch(`${runtime.url}/htp/${route}`, {
            method: body ? 'POST' : 'GET',
            body: body && JSON.stringify(body),
            headers: { Authorization: 'Bearer fixture-token' },
        });
    const modelsResponse = await call('models');
    const { models } = await modelsResponse.json();
    const model = models.find(({ id }) => id === 'openai/gpt-5');
    assert.ok(model?.hasApiKey);
    assert.equal(model.apiKeyProviderName, 'OpenAI');

    // Exercise registration through the production composition and HTTP model picker.
    const vireonix = models.find(({ id }) => id === 'vireonix/fixture-model');
    assert.ok(vireonix?.hasApiKey);
    assert.equal(vireonix.apiKeyEnvVar, undefined);
    assert.equal(vireonix.apiKeyProviderName, undefined);
    assert.ok(!JSON.stringify(models).includes(saved));
    const created = await call('sessions', { modelId: model.id });
    assert.equal(created.status, 200);
    session = await WorkspaceManager.resume(runtime.services.workspaces.quick(), (await created.json()).id);

    await session.sendMessage({ content: 'First key', untilIdle: true });
    saved = 'fixture-replacement';
    await session.sendMessage({ content: 'Replacement key', untilIdle: true });
    saved = undefined;
    await session.sendMessage({ content: 'Fallback key', untilIdle: true });

    for (const [phrase, expectedUrl, expectedKey] of [
        ['First key', 'https://api.openai.com/v1/responses', 'fixture-saved'],
        ['Replacement key', 'https://api.openai.com/v1/responses', 'fixture-replacement'],
        ['Fallback key', 'https://proxy.example.test/v1/responses', 'fixture-dotenv'],
    ]) {
        const request = outbound.find(({ prompt }) => prompt?.includes(phrase));
        assert.equal(request?.url, expectedUrl);
        assert.equal(request.key, `Bearer ${expectedKey}`);
        assert.equal(request.marker, null);
    }

    assert.equal(process.env.OPENAI_API_KEY, 'fixture-dotenv');
});
