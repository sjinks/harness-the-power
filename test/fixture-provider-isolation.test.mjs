import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { EXTERNAL_FETCH_MARKER, guardFetch } from './helpers/guarded-fetch.mjs';
import { startRuntime } from './helpers/runtime.mjs';

const { Request, Response } = globalThis;

test('runtime fetch guard blocks external destinations and unsafe redirect following before forwarding', async () => {
    const calls = [];
    const reports = [];
    const fetch = guardFetch(
        async (input, init) => {
            calls.push({ input, init });

            return new Response(null, { status: 200 });
        },
        (message) => reports.push(message),
    );

    await assert.rejects(fetch('https://user:password@vireonix.ai/v1/models?key=secret'), /Unexpected external fetch/);
    await assert.rejects(fetch(new Request('https://models.dev/api.json')), /Unexpected external fetch/);
    assert.deepEqual(calls, []);
    assert.deepEqual(reports, [
        `${EXTERNAL_FETCH_MARKER} https://vireonix.ai`,
        `${EXTERNAL_FETCH_MARKER} https://models.dev`,
    ]);

    await fetch('http://127.0.0.1:1234/fixture');
    await fetch('http://[::1]:1234/fixture', { redirect: 'manual' });
    await fetch('data:text/plain,fixture');
    assert.equal(calls[0].init.redirect, 'error');
    assert.equal(calls[1].init.redirect, 'manual');
    assert.equal(calls[2].init, undefined);
});

test('subprocess fixture catalog is deterministic on discovery and refresh with or without the scripted model', async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'htp-provider-isolation-'));
    t.after(() => rm(home, { recursive: true, force: true }));

    for (const mockModel of ['1', '0']) {
        const runtime = await startRuntime({
            env: {
                HOME: home,
                USERPROFILE: home,
                COPILOT_HOME: join(home, 'copilot'),
                HTP_APP_ROOT: home,
                HTP_MOCK_MODEL: mockModel,
                OPENAI_API_KEY: '',
            },
        });

        try {
            for (const endpoint of ['/htp/models', '/htp/models?refresh=1']) {
                const { models } = await runtime.call('GET', endpoint);
                const ids = models.map(({ id }) => id);

                assert.ok(ids.includes('openai/gpt-5.1'));
                assert.ok(ids.includes('deepseek/deepseek-v4-pro'));
                assert.equal(ids.includes('mock/scripted'), mockModel === '1');
                assert.ok(
                    ids.every(
                        (id) => ['openai/gpt-5.1', 'deepseek/deepseek-v4-pro'].includes(id) || id.startsWith('mock/'),
                    ),
                );
                assert.ok(!runtime.log.includes(EXTERNAL_FETCH_MARKER));
            }
        } finally {
            // stop() also fails on any unexpected fetch attempted during asynchronous teardown.
            await runtime.stop();
        }
    }
});

test('the SDK offline preload overrides inherited development settings before entry imports', () => {
    const preload = new URL('./helpers/offline-sdk.mjs', import.meta.url).href;
    const child = spawnSync(
        process.execPath,
        ['--import', preload, '--input-type=module', '-e', 'process.stdout.write(process.env.MASTRA_OFFLINE)'],
        { env: { ...process.env, MASTRA_DEV: '1', MASTRA_OFFLINE: '0' }, encoding: 'utf8' },
    );

    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, '1');
});

test('runtime teardown fails if the child catches a blocked external fetch', async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'htp-guard-teardown-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const stub = join(home, 'non-forwarding-fetch.mjs');
    const probe = join(home, 'probe.mjs');
    await writeFile(
        stub,
        `
const localFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    // This fallback is installed before the guard: even a missing guard cannot send the probe externally.
    if (url.protocol !== 'data:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
        return new Response(null, { status: 503 });
    }
    return localFetch(input, init);
};
`,
    );
    await writeFile(probe, "await fetch('https://unexpected.invalid/mock-probe').catch(() => {});");
    const runtime = await startRuntime({
        env: {
            HOME: home,
            USERPROFILE: home,
            COPILOT_HOME: join(home, 'copilot'),
            HTP_APP_ROOT: home,
            NODE_OPTIONS: `--import=${pathToFileURL(stub).href}`,
        },
        nodeArgs: ['--import', pathToFileURL(probe).href],
    });

    await assert.rejects(
        runtime.stop(),
        /Unexpected external fetch in runtime fixture: https:\/\/unexpected\.invalid/u,
    );
});
