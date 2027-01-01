import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadWorkspaceEnvironment, workspaceToolEnvironment } from '../dist/runtime/env.js';
import { startRuntime } from './helpers/runtime.mjs';

function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), 'htp-env-isolation-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    return root;
}

test('the trusted workspace reader is pure and refuses a linked file outside the workspace', (t) => {
    const root = fixture(t);
    const a = join(root, 'a');
    const b = join(root, 'b');
    mkdirSync(a);
    mkdirSync(b);
    writeFileSync(join(a, '.env'), 'HTP_ENV_FIXTURE=alpha\n');
    writeFileSync(join(b, '.env'), 'HTP_ENV_FIXTURE=beta\n');

    const original = process.env.HTP_ENV_FIXTURE;

    assert.deepEqual(loadWorkspaceEnvironment(a, false), {});
    assert.deepEqual(loadWorkspaceEnvironment(a, true), { HTP_ENV_FIXTURE: 'alpha' });
    assert.deepEqual(loadWorkspaceEnvironment(b, true), { HTP_ENV_FIXTURE: 'beta' });
    assert.equal(process.env.HTP_ENV_FIXTURE, original);
    assert.deepEqual(workspaceToolEnvironment({ HTP_ENV_FIXTURE: 'alpha' }, { HTP_ENV_FIXTURE: 'global' }), {
        HTP_ENV_FIXTURE: 'global',
    });
    rmSync(join(a, '.env'));

    if (process.platform !== 'win32') {
        symlinkSync(join(b, '.env'), join(a, '.env'));
    }

    assert.deepEqual(loadWorkspaceEnvironment(a, true), {});
});

test('two trusted workspaces, untrusted workspaces, and quick chat never share dotenv defaults or model keys', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'htp-env-isolation-'));
    let runtime;
    t.after(async () => {
        try {
            await runtime?.stop();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
    const home = join(root, 'home');
    const copilot = join(home, '.copilot');
    const a = join(root, 'alpha');
    const b = join(root, 'beta');
    mkdirSync(join(copilot, 'hooks'), { recursive: true });
    mkdirSync(a);
    mkdirSync(b);

    const log = join(root, 'hook-log.jsonl');
    const hook = join(root, 'hook.cjs');
    // Only record synthetic fixture variables, never the application's actual credentials.
    writeFileSync(
        hook,
        "require('node:fs').appendFileSync(process.argv[2], JSON.stringify({ value: process.env.HTP_ENV_FIXTURE ?? null, precedence: process.env.HTP_ENV_PRECEDENCE ?? null }) + '\\n'); console.log('{}');",
    );
    writeFileSync(
        join(copilot, 'hooks', 'env.json'),
        JSON.stringify({
            version: 1,
            hooks: { sessionStart: [{ exec: process.execPath, args: [hook, log] }] },
        }),
    );

    const writeEnv = (path, value) =>
        writeFileSync(
            join(path, '.env'),
            `HTP_ENV_FIXTURE=${value}\nHTP_ENV_PRECEDENCE=local\nOPENAI_API_KEY=fixture-${value}\n`,
        );

    writeEnv(a, 'alpha');
    writeEnv(b, 'beta');

    runtime = await startRuntime({
        env: {
            HOME: home,
            COPILOT_HOME: copilot,
            HTP_ENV_FIXTURE: undefined,
            HTP_ENV_PRECEDENCE: 'global',
            OPENAI_API_KEY: undefined,
            DEEPSEEK_API_KEY: 'fixture-global-key',
        },
    });

    const open = (path) => runtime.call('POST', '/htp/workspaces/open', { path });
    const trust = (path, trusted) => runtime.call('POST', '/htp/workspaces/trust', { path, trusted });
    const readEntries = () =>
        existsSync(log)
            ? readFileSync(log, 'utf8')
                  .trim()
                  .split('\n')
                  .filter(Boolean)
                  .map((line) => JSON.parse(line))
            : [];
    const checkSession = async (workspacePath, expected) => {
        const before = readEntries().length;
        const result = await runtime.call(
            'POST',
            '/htp/sessions',
            { workspacePath, modelId: 'mock/scripted' },
            { raw: true },
        );

        assert.equal(result.status, 200, JSON.stringify(result.body));
        const entries = readEntries();

        assert.equal(entries.length, before + 1, 'each new session actually ran its hook');

        assert.deepEqual(entries.at(-1), { value: expected, precedence: 'global' });
    };

    await open(a);
    await checkSession(a, null);
    await trust(a, true);
    await checkSession(a, 'alpha');

    await open(b);
    await checkSession(b, null);
    await trust(b, true);
    await checkSession(b, 'beta');
    await checkSession(a, 'alpha');
    await checkSession(undefined, null);

    const modelView = await runtime.call('GET', `/htp/models?workspace=${encodeURIComponent(a)}&refresh=1`);
    const openai = modelView.models.find(({ id }) => id === 'openai/gpt-5.1');
    const deepseek = modelView.models.find(({ id }) => id === 'deepseek/deepseek-v4-pro');

    assert.equal(openai?.hasApiKey, false, 'a project key never enables a model');
    assert.equal(deepseek?.hasApiKey, true, 'the global key still enables its model');

    writeEnv(a, 'alpha-updated');
    await runtime.call('POST', '/htp/workspaces/refresh', { path: a });
    await checkSession(a, 'alpha-updated');
    await checkSession(b, 'beta');

    await runtime.call('POST', '/htp/workspaces/close', { path: a });
    await checkSession(b, 'beta');
    await trust(b, false);
    await checkSession(b, null);
    await checkSession(undefined, null);
});
