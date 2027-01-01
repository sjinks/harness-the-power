import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SettingsStore } from '../dist/runtime/settings.js';
import {
    DEFAULT_CODEX_KEEP_USER_TOKENS,
    DEFAULT_COMPACTION_CONTEXT_TOKENS,
    DEFAULT_COMPACTION_THRESHOLD_PERCENT,
    DEFAULT_OBSERVATION_MESSAGE_TOKENS,
    DEFAULT_PI_KEEP_RECENT_TOKENS,
    DEFAULT_PI_RESERVE_TOKENS,
    DEFAULT_REFLECTION_OBSERVATION_TOKENS,
    MAX_COMPACTION_CONTEXT_TOKENS,
} from '../dist/shared/compaction.js';

async function settingsFile(t) {
    const directory = await mkdtemp(join(tmpdir(), 'htp-compaction-settings-'));
    t.after(() => rm(directory, { recursive: true, force: true }));

    return join(directory, 'settings.json');
}

const strategySettings = [
    'compactionStrategy',
    'compactionReflectorModelId',
    'compactionMessageTokens',
    'compactionObservationTokens',
    'compactionCaveman',
    'compactionObserveAttachments',
    'compactionReserveTokens',
    'compactionKeepRecentTokens',
    'compactionCodexMaxTokens',
    'compactionCodexKeepUserTokens',
];

test('strategy settings expose documented defaults and preserve legacy defaults', async (t) => {
    const settings = new SettingsStore(await settingsFile(t)).get();
    assert.equal(settings.compactionStrategy, 'observational');
    assert.equal(settings.compactionReflectorModelId, null);
    assert.equal(settings.compactionMessageTokens, null);
    assert.equal(settings.compactionObservationTokens, null);
    assert.equal(settings.compactionCaveman, false);
    assert.equal(settings.compactionObserveAttachments, 'sdk-default');
    assert.equal(settings.compactionReserveTokens, 16_384);
    assert.equal(settings.compactionKeepRecentTokens, 20_000);
    assert.equal(settings.compactionCodexMaxTokens, null);
    assert.equal(settings.compactionCodexKeepUserTokens, 20_000);
    assert.equal(settings.compactionContextTokens, DEFAULT_COMPACTION_CONTEXT_TOKENS);
    assert.equal(settings.compactionThresholdPercent, DEFAULT_COMPACTION_THRESHOLD_PERCENT);
    assert.equal(settings.compactionModelId, undefined);
    assert.equal(DEFAULT_OBSERVATION_MESSAGE_TOKENS, 30_000);
    assert.equal(DEFAULT_REFLECTION_OBSERVATION_TOKENS, 40_000);
    assert.equal(DEFAULT_PI_RESERVE_TOKENS, 16_384);
    assert.equal(DEFAULT_PI_KEEP_RECENT_TOKENS, 20_000);
    assert.equal(DEFAULT_CODEX_KEEP_USER_TOKENS, 20_000);
});

test('strategy settings round-trip independently and remain saved while inactive', async (t) => {
    const file = await settingsFile(t);
    const settings = new SettingsStore(file);
    const values = {
        compactionStrategy: 'codex',
        compactionModelId: 'openai/gpt-4.1-mini',
        compactionReflectorModelId: null,
        compactionMessageTokens: 1,
        compactionObservationTokens: MAX_COMPACTION_CONTEXT_TOKENS,
        compactionCaveman: true,
        compactionObserveAttachments: false,
        compactionReserveTokens: 0,
        compactionKeepRecentTokens: MAX_COMPACTION_CONTEXT_TOKENS,
        compactionCodexMaxTokens: MAX_COMPACTION_CONTEXT_TOKENS,
        compactionCodexKeepUserTokens: 0,
    };

    settings.update(values);

    for (const snapshot of [settings.get(), new SettingsStore(file).get()]) {
        for (const [key, value] of Object.entries(values)) {
            assert.equal(snapshot[key], value, `${key} must round-trip`);
        }
    }

    settings.update({ compactionStrategy: 'pi', compactionObserveAttachments: 'auto' });
    const inactive = new SettingsStore(file).get();
    assert.equal(inactive.compactionStrategy, 'pi');
    assert.equal(inactive.compactionObserveAttachments, 'auto');

    for (const key of strategySettings.filter(
        (key) => !['compactionStrategy', 'compactionObserveAttachments'].includes(key),
    )) {
        assert.equal(inactive[key], values[key], `${key} must survive a strategy switch`);
    }
});

test('invalid strategy setting patches reject atomically without writing or notifying', async (t) => {
    const file = await settingsFile(t);
    const settings = new SettingsStore(file);
    settings.update({ compactionStrategy: 'pi', compactionReserveTokens: 400 });
    const saved = await readFile(file, 'utf8');
    const previous = settings.get();
    let notifications = 0;
    settings.onChange(() => {
        notifications += 1;
    });

    const invalid = [
        ['compactionStrategy', null],
        ['compactionStrategy', 'automatic'],
        ['compactionModelId', 'gpt-4.1'],
        ['compactionReflectorModelId', 7],
        ['compactionReflectorModelId', 'gpt-4.1'],
        ['compactionMessageTokens', 0],
        ['compactionMessageTokens', 2.5],
        ['compactionMessageTokens', MAX_COMPACTION_CONTEXT_TOKENS + 1],
        ['compactionObservationTokens', '40000'],
        ['compactionCaveman', null],
        ['compactionCaveman', 'true'],
        ['compactionObserveAttachments', null],
        ['compactionObserveAttachments', 'images'],
        ['compactionReserveTokens', -1],
        ['compactionReserveTokens', MAX_COMPACTION_CONTEXT_TOKENS + 1],
        ['compactionKeepRecentTokens', 1.5],
        ['compactionCodexMaxTokens', 0],
        ['compactionCodexMaxTokens', MAX_COMPACTION_CONTEXT_TOKENS + 1],
        ['compactionCodexKeepUserTokens', null],
    ];

    for (const [key, value] of invalid) {
        assert.throws(
            () => settings.update({ compactionStrategy: 'observational', [key]: value }),
            { status: 400 },
            `${key}=${String(value)} should be rejected`,
        );
        assert.strictEqual(settings.get(), previous, `${key} must not partially apply the patch`);
        assert.equal(await readFile(file, 'utf8'), saved, `${key} must not change persisted settings`);
    }

    assert.equal(notifications, 0);
});

test('invalid saved strategy fields fall back individually while legacy fields survive', async (t) => {
    const file = await settingsFile(t);
    await writeFile(
        file,
        JSON.stringify({
            compactionContextTokens: 48_000,
            compactionThresholdPercent: 65,
            compactionModelId: 'openai/gpt-4.1-mini',
            compactionStrategy: 'unknown',
            compactionReflectorModelId: 'gpt-4.1',
            compactionMessageTokens: 1.5,
            compactionObservationTokens: MAX_COMPACTION_CONTEXT_TOKENS + 1,
            compactionCaveman: 'yes',
            compactionObserveAttachments: null,
            compactionReserveTokens: -1,
            compactionKeepRecentTokens: MAX_COMPACTION_CONTEXT_TOKENS + 1,
            compactionCodexMaxTokens: 0,
            compactionCodexKeepUserTokens: 3.2,
        }),
    );

    const settings = new SettingsStore(file).get();
    assert.equal(settings.compactionStrategy, 'observational');
    assert.equal(settings.compactionReflectorModelId, null);
    assert.equal(settings.compactionMessageTokens, null);
    assert.equal(settings.compactionObservationTokens, null);
    assert.equal(settings.compactionCaveman, false);
    assert.equal(settings.compactionObserveAttachments, 'sdk-default');
    assert.equal(settings.compactionReserveTokens, 16_384);
    assert.equal(settings.compactionKeepRecentTokens, 20_000);
    assert.equal(settings.compactionCodexMaxTokens, null);
    assert.equal(settings.compactionCodexKeepUserTokens, 20_000);
    assert.equal(settings.compactionContextTokens, 48_000);
    assert.equal(settings.compactionThresholdPercent, 65);
    assert.equal(settings.compactionModelId, 'openai/gpt-4.1-mini');
});

test('legacy saved compaction settings gain strategy defaults without losing the shared model', async (t) => {
    const file = await settingsFile(t);
    await writeFile(
        file,
        JSON.stringify({
            compactionContextTokens: 64_000,
            compactionThresholdPercent: 70,
            compactionModelId: 'anthropic/claude-3-7-sonnet',
        }),
    );

    const settings = new SettingsStore(file).get();
    assert.equal(settings.compactionContextTokens, 64_000);
    assert.equal(settings.compactionThresholdPercent, 70);
    assert.equal(settings.compactionModelId, 'anthropic/claude-3-7-sonnet');
    assert.equal(settings.compactionStrategy, 'observational');
    assert.equal(settings.compactionReflectorModelId, null);
    assert.equal(settings.compactionMessageTokens, null);
    assert.equal(settings.compactionObservationTokens, null);
    assert.equal(settings.compactionCaveman, false);
    assert.equal(settings.compactionObserveAttachments, 'sdk-default');
});

test('explicit attachment choices survive reload separately from the legacy default', async (t) => {
    const file = await settingsFile(t);
    const settings = new SettingsStore(file);

    for (const policy of ['auto', true, false, 'sdk-default']) {
        settings.update({ compactionObserveAttachments: policy });
        assert.equal(new SettingsStore(file).get().compactionObserveAttachments, policy);
    }
});
