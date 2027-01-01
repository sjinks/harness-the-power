import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SettingsStore } from '../dist/runtime/settings.js';
import { DEFAULT_EXECUTION_SETTINGS, EXECUTION_SETTING_RANGES } from '../dist/shared/execution-limits.js';
import { observe, startRuntime } from './helpers/runtime.mjs';

async function settingsFile(t) {
    const directory = await mkdtemp(join(tmpdir(), 'htp-execution-settings-'));
    t.after(() => rm(directory, { recursive: true, force: true }));

    return join(directory, 'settings.json');
}

test('execution limit patches persist independently and survive settings reload', async (t) => {
    const file = await settingsFile(t);
    const settings = new SettingsStore(file);
    const values = { executionMaxSteps: 7, executionMaxTokens: 12_345, executionStagnantSteps: 4, goalMaxRuns: 9 };

    for (const [key, value] of Object.entries(values)) {
        settings.update({ [key]: value });
    }

    const reloaded = new SettingsStore(file).get();

    for (const [key, value] of Object.entries(values)) {
        assert.equal(reloaded[key], value);
    }

    assert.equal(reloaded.permissionPreset, 'manual');
});

test('zero disables each saved limit independently without replacing other limits on reload', async (t) => {
    const file = await settingsFile(t);
    const positive = { executionMaxSteps: 7, executionMaxTokens: 50, executionStagnantSteps: 4, goalMaxRuns: 9 };

    for (const key of Object.keys(positive)) {
        const settings = new SettingsStore(file);
        settings.update(positive);
        settings.update({ [key]: 0 });
        const reloaded = new SettingsStore(file).get();

        for (const other of Object.keys(positive)) {
            assert.equal(reloaded[other], other === key ? 0 : positive[other]);
        }
    }

    const settings = new SettingsStore(file);
    settings.update({ executionMaxSteps: 0, executionMaxTokens: 0, executionStagnantSteps: 0, goalMaxRuns: 0 });
    const reloaded = new SettingsStore(file).get();

    for (const key of Object.keys(positive)) {
        assert.equal(reloaded[key], 0);
    }
});

test('invalid execution limits reject the whole patch without persistence or notifications', async (t) => {
    const file = await settingsFile(t);
    const settings = new SettingsStore(file);
    settings.update({ executionMaxSteps: 5 });
    const saved = await readFile(file, 'utf8');
    const previous = settings.get();
    let notifications = 0;
    settings.onChange(() => {
        notifications += 1;
    });

    for (const [key, range] of Object.entries(EXECUTION_SETTING_RANGES)) {
        for (const value of [-1, 1.5, range.max + 1, '2', null, Infinity, NaN]) {
            assert.throws(() => settings.update({ permissionPreset: 'allow-all', [key]: value }), { status: 400 });
            assert.strictEqual(settings.get(), previous, `${key} must not partially apply a rejected patch`);
            assert.equal(await readFile(file, 'utf8'), saved);
        }
    }

    assert.equal(notifications, 0);
});

test('settings API changes reach an existing controller on its next execution', async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'htp-limit-api-'));
    const copilot = join(home, 'copilot');
    const workspace = join(home, 'workspace');
    await mkdir(copilot);
    await mkdir(join(workspace, 'src/feature'), { recursive: true });
    await writeFile(join(workspace, 'src/feature/feature.ts'), 'export const value = 1;');
    let runtime;
    t.after(async () => {
        await runtime?.stop();
        await rm(home, { recursive: true, force: true });
    });
    runtime = await startRuntime({ env: { HOME: home, COPILOT_HOME: copilot, HTP_DATA_DIR: join(home, 'data') } });
    const info = await runtime.call('POST', '/htp/workspaces/open', { path: workspace });
    const session = await runtime.call('POST', '/htp/sessions', { workspacePath: workspace, modelId: 'mock/scripted' });
    const turn = async () => {
        const observed = observe(runtime.client, info.controllerId, session.id);

        try {
            await runtime.call('POST', `/htp/sessions/${session.id}/messages`, {
                workspacePath: workspace,
                content: 'Read the fixture [mock:inspect]',
            });
            await observed.waitFor((event) => event.type === 'agent_end', { label: 'turn completion' });

            return observed.events;
        } finally {
            observed.close();
        }
    };
    const first = await turn();
    assert.equal(first.find((event) => event.type === 'agent_end').reason, 'complete');
    assert.equal(first.filter((event) => event.type === 'error').length, 0);
    await runtime.call('PUT', '/htp/settings', { executionMaxSteps: 1, goalMaxRuns: 2 });
    const invalid = await runtime.call(
        'PUT',
        '/htp/settings',
        { executionMaxSteps: -1, goalMaxRuns: 5 },
        { raw: true },
    );

    assert.equal(invalid.status, 400);
    assert.equal((await runtime.call('GET', '/htp/settings')).goalMaxRuns, 2);
    const next = await turn();
    assert.equal(next.filter((event) => event.type === 'tool_start').length, 1);
    assert.match(JSON.stringify(next.filter((event) => event.type === 'error')), /1-step budget was exhausted/);
    const disabled = { executionMaxSteps: 0, executionMaxTokens: 0, executionStagnantSteps: 0, goalMaxRuns: 0 };
    await runtime.call('PUT', '/htp/settings', disabled);
    const unlimited = await turn();
    assert.equal(unlimited.find((event) => event.type === 'agent_end').reason, 'complete');
    assert.equal(unlimited.filter((event) => event.type === 'error').length, 0);
    const observedGoal = observe(runtime.client, info.controllerId, session.id);

    try {
        const created = await runtime.call(
            'PUT',
            `/htp/sessions/${session.id}/goal?workspace=${encodeURIComponent(workspace)}`,
            {
                action: 'set',
                objective: 'Complete the fixture goal.',
            },
        );

        assert.equal(created.maxRuns, 0, 'the API must not expose the native unlimited sentinel');
        await observedGoal.waitFor((event) => event.type === 'agent_end', { label: 'unlimited goal completion' });
        const completed = await runtime.call(
            'GET',
            `/htp/sessions/${session.id}/goal?workspace=${encodeURIComponent(workspace)}`,
        );

        assert.equal(completed.status, 'done');
        assert.equal(completed.maxRuns, 0);
    } finally {
        observedGoal.close();
    }

    await runtime.stop();
    runtime = await startRuntime({ env: { HOME: home, COPILOT_HOME: copilot, HTP_DATA_DIR: join(home, 'data') } });
    const reloaded = await runtime.call('GET', '/htp/settings');

    for (const key of Object.keys(disabled)) {
        assert.equal(reloaded[key], 0);
    }

    await runtime.call('POST', '/htp/workspaces/open', { path: workspace });
    const restoredGoal = await runtime.call(
        'GET',
        `/htp/sessions/${session.id}/goal?workspace=${encodeURIComponent(workspace)}`,
    );

    assert.equal(restoredGoal.maxRuns, 0);
    assert.equal(restoredGoal.status, 'done');
});

test('invalid saved limits fall back independently while valid limits and older settings survive', async (t) => {
    const file = await settingsFile(t);
    await writeFile(
        file,
        JSON.stringify({
            executionMaxSteps: -1,
            executionMaxTokens: '500',
            executionStagnantSteps: 2.5,
            goalMaxRuns: 8,
            gitCoAuthor: 'Fixture <fixture@example.com>',
        }),
    );
    const settings = new SettingsStore(file).get();

    for (const key of ['executionMaxSteps', 'executionMaxTokens', 'executionStagnantSteps']) {
        assert.equal(settings[key], DEFAULT_EXECUTION_SETTINGS[key]);
    }

    assert.equal(settings.goalMaxRuns, 8);
    assert.equal(settings.gitCoAuthor, 'Fixture <fixture@example.com>');
    await writeFile(file, JSON.stringify({ gitCoAuthor: '' }));
    const migrated = new SettingsStore(file).get();
    assert.equal(migrated.gitCoAuthor, '');

    for (const key of Object.keys(EXECUTION_SETTING_RANGES)) {
        assert.equal(migrated[key], DEFAULT_EXECUTION_SETTINGS[key]);
    }
});
