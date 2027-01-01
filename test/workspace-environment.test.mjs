import assert from 'node:assert/strict';
import fs, {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readWorkspaceEnvironment, workspaceToolEnvironment, environmentValue } from '../dist/runtime/env.js';
import { sandboxEnvironment } from '../dist/runtime/sandbox-env.js';
import { startRuntime } from './helpers/runtime.mjs';

function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), 'htp-env-isolation-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    return root;
}

test('the trusted workspace reader is pure and refuses a linked file outside the workspace', (t) => {
    const root = realpathSync(fixture(t));
    const a = join(root, 'a');
    const b = join(root, 'b');
    mkdirSync(a);
    mkdirSync(b);
    writeFileSync(join(a, '.env'), 'HTP_ENV_FIXTURE=alpha\n');
    writeFileSync(join(b, '.env'), 'HTP_ENV_FIXTURE=beta\n');

    const original = process.env.HTP_ENV_FIXTURE;

    assert.deepEqual(readWorkspaceEnvironment(a, false).variables, {});
    assert.deepEqual(readWorkspaceEnvironment(a, true).variables, { HTP_ENV_FIXTURE: 'alpha' });
    assert.deepEqual(readWorkspaceEnvironment(b, true).variables, { HTP_ENV_FIXTURE: 'beta' });
    assert.equal(process.env.HTP_ENV_FIXTURE, original);
    assert.deepEqual(workspaceToolEnvironment({ HTP_ENV_FIXTURE: 'alpha' }, { HTP_ENV_FIXTURE: 'global' }), {
        HTP_ENV_FIXTURE: 'global',
    });
    rmSync(join(a, '.env'));

    if (process.platform !== 'win32') {
        symlinkSync(join(b, '.env'), join(a, '.env'));
    }

    assert.deepEqual(readWorkspaceEnvironment(a, true).variables, {});

    if (process.platform !== 'win32') {
        assert.match(readWorkspaceEnvironment(a, true).ignoredReason, /regular .env/);
        rmSync(a, { recursive: true, force: true });
        symlinkSync(b, a, 'dir');
        const read = readWorkspaceEnvironment(a, true);
        assert.deepEqual(read.variables, {});
        assert.match(read.ignoredReason, /root has changed/);
    }
});

test('dotenv is not parsed if the entry changes between validation and open', (t) => {
    const root = realpathSync(fixture(t));
    const file = join(root, '.env');
    writeFileSync(file, 'HTP_ENV_FIXTURE=original\n');
    const originalOpen = fs.openSync;

    t.mock.method(fs, 'openSync', function (path, ...args) {
        if (path === file) {
            fs.renameSync(file, join(root, 'original'));
            writeFileSync(file, 'HTP_ENV_FIXTURE=replacement\n');
        }

        return originalOpen(path, ...args);
    });
    syncBuiltinESMExports();

    try {
        const read = readWorkspaceEnvironment(root, true);
        assert.deepEqual(read.variables, {});
        assert.match(read.ignoredReason, /changed during opening/);
    } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
    }
});

test('Windows environment precedence and allowlisting preserve the host Path', () => {
    const merged = workspaceToolEnvironment(
        { PATH: 'project', pythonpath: 'project', secret: 'not for the shell' },
        { Path: 'host', PythonPath: 'host-python', npm_config_registry: 'fixture' },
        'win32',
    );

    assert.equal(environmentValue(merged, 'Path', 'win32'), 'host');
    assert.deepEqual(sandboxEnvironment(merged, 'win32'), {
        PATH: 'host',
        PYTHONPATH: 'host-python',
        NPM_CONFIG_REGISTRY: 'fixture',
    });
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
            HTP_APP_ROOT: root,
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
    const refreshed = await runtime.call('POST', '/htp/workspaces/refresh', { path: a, force: false });
    assert.equal(refreshed.rebuilt, true, 'the explicit non-forced refresh observes the changed environment');
    await checkSession(a, 'alpha-updated');
    await checkSession(b, 'beta');

    await runtime.call('POST', '/htp/workspaces/close', { path: a });
    await checkSession(b, 'beta');
    await trust(b, false);
    await checkSession(b, null);
    await checkSession(undefined, null);
});
