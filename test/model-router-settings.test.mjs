import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SettingsStore } from '../dist/runtime/settings.js';
import { discoverCustomizations } from '../dist/runtime/customizations/index.js';
import { buildAgentPrompt } from '../dist/runtime/prompts/agent-prompt.js';

// Regression: ordinary language models must never become decision-model settings.
test('classifier settings reject unsupported providers/models without altering saved settings', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'htp-router-settings-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const file = join(root, 'settings.json');
    const settings = new SettingsStore(file);
    assert.equal(settings.get().classifierModelId, undefined);
    const supportedModels = [
        'typesafe-ai/jev-latest',
        'openai/gpt-6-luna',
        'anthropic/claude-haiku-4-5-20251001',
        'google/gemini-decision-1',
    ];

    for (const classifierModelId of supportedModels) {
        settings.update({ classifierModelId });
        assert.equal(settings.get().classifierModelId, classifierModelId);
    }

    settings.update({ classifierModelId: 'openai/gpt-6-luna' });

    for (const classifierModelId of ['openai/gpt-5', 'chatgpt/gpt-6-luna', 'ollama/router', '', 42]) {
        assert.throws(() => settings.update({ classifierModelId }), /supported decision model/);
        assert.equal(settings.get().classifierModelId, 'openai/gpt-6-luna');
    }

    assert.equal(new SettingsStore(file).get().classifierModelId, 'openai/gpt-6-luna');
    settings.update({ classifierModelId: null });
    assert.equal(new SettingsStore(file).get().classifierModelId, null);
});

// Regression: discovery refresh must pick up creation, invalid edits, and removal.
test('customization snapshots include router diagnostics and change their fingerprint on router edits', (t) => {
    const home = mkdtempSync(join(tmpdir(), 'htp-router-snapshot-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const copilotHome = join(home, '.copilot');
    const discover = () => discoverCustomizations({ home, copilotHome });
    const before = discover();
    const directory = join(home, '.agents', 'model-routers');
    mkdirSync(directory, { recursive: true });
    const path = join(directory, 'daily.model-router.yaml');
    writeFileSync(path, 'version: 1\ndisplay-name: Daily\nroutes:\n  - name: quick\n    model: openai/gpt-5\n');
    const added = discover();
    assert.equal(added.modelRouters[0]?.displayName, 'Daily');
    assert.notEqual(added.fingerprint, before.fingerprint);
    assert.equal(discover().fingerprint, added.fingerprint);
    writeFileSync(path, 'version: 999\n');
    const invalid = discover();
    assert.deepEqual(invalid.modelRouters, []);
    assert.equal(invalid.modelRouterIssues[0]?.path, path);
    assert.notEqual(invalid.fingerprint, added.fingerprint);
    unlinkSync(path);
    const removed = discover();
    assert.deepEqual(removed.modelRouters, []);
    assert.deepEqual(removed.modelRouterIssues, []);
    assert.notEqual(removed.fingerprint, invalid.fingerprint);
});

// Regression: route instructions must be included once and disappear on direct selection.
test('agent prompt includes route guidance once alongside existing policies', () => {
    const context = {
        systemPrompt: 'Existing policy.',
        instructions: 'Workspace rules.',
        toolGuidance: ['Use tools.'],
        gitCoAuthor: '',
    };
    const routed = buildAgentPrompt({ ...context, routeGuidance: 'Verify the implementation.' });
    assert.equal(routed.split('Verify the implementation.').length - 1, 1);
    assert.ok(routed.startsWith('Existing policy.'));
    assert.match(routed, /Workspace rules\./);
    assert.match(routed, /within the existing instructions and policies/);
    assert.doesNotMatch(buildAgentPrompt(context), /User-defined route guidance|Verify the implementation/);
});
