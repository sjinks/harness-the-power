import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDaybreakModels } from '../scripts/update-daybreak-models.mjs';
import { daybreakBlueModels } from '../dist/shared/daybreak-models.generated.js';
import { supportsDaybreakBlue } from '../dist/shared/daybreak.js';

const guide = [
    '## Daybreak model access',
    '| Cyber models | Required approval | Value to send |',
    '| --- | --- | --- |',
    '| `gpt-fixture-cyber` | Red | `daybreak_red` |',
    '',
    '| General-purpose models | Required approval | Value to send |',
    '| --- | --- | --- |',
    '| `gpt-fixture-red` | Red | `daybreak_blue` |',
    '| `gpt-fixture-blue` | Blue or Red | `daybreak_blue` |',
    '',
    '## Following section',
].join('\n');

test('the guide parser extracts approval tiers for general-purpose models only', () => {
    assert.deepEqual(
        parseDaybreakModels(guide),
        new Map([
            ['gpt-fixture-red', 'red'],
            ['gpt-fixture-blue', 'blue-or-red'],
        ]),
    );
});

test('the guide parser rejects changed table layout, unknown tiers, and duplicate model IDs', () => {
    assert.throws(
        () =>
            parseDaybreakModels(
                guide.replace('General-purpose models | Required approval', 'General-purpose models | Approval'),
            ),
        /one general-purpose model table/u,
    );
    assert.throws(() => parseDaybreakModels(guide.replace('Blue or Red', 'Other')), /Unexpected or duplicate row/u);
    assert.throws(
        () => parseDaybreakModels(guide.replace('gpt-fixture-blue', 'gpt-fixture-red')),
        /Unexpected or duplicate row/u,
    );
});

test('the generated catalog exposes model compatibility for both OpenAI connections', () => {
    assert.equal(daybreakBlueModels.get('gpt-6.2-sol'), 'red');
    assert.equal(daybreakBlueModels.get('gpt-6-luna'), 'blue-or-red');

    for (const provider of ['openai', 'chatgpt']) {
        assert.equal(supportsDaybreakBlue(`${provider}/gpt-6.2-sol`), true);
        assert.equal(supportsDaybreakBlue(`${provider}/gpt-6.2-cyber`), false);
    }

    assert.equal(supportsDaybreakBlue('openrouter/gpt-6.2-sol'), false);
});
