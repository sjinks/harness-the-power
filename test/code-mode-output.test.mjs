import assert from 'node:assert/strict';
import test from 'node:test';
import { codeModelOutput, visibleCodeModeEvidence } from '../dist/runtime/code-mode-output.js';

const resultId = '2af829a5-2348-4c91-aacd-bf748b45ef8b';

function strings(value) {
    const found = [];
    const pending = [value];

    while (pending.length) {
        const item = pending.pop();
        if (typeof item === 'string') found.push(item);
        else if (item && typeof item === 'object') pending.push(...Object.values(item));
    }

    return found;
}

test('small Code Mode values keep their complete original evidence', () => {
    const outcome = { success: true, result: { path: 'file.ts', value: 'COMPLETE_FACT' }, logs: [] };
    assert.equal(codeModelOutput(outcome).type, 'json');
    assert.equal(visibleCodeModeEvidence(outcome).value, outcome);
});

test('visible evidence includes body and index excerpts without consuming hidden source lines', () => {
    const outcome = {
        success: true,
        result: [
            'body.ts\n  1→BODY_VISIBLE_FACT\n' + 'ordinary source words\n'.repeat(1000),
            'index.ts\n  1→INDEX_VISIBLE_FACT\n' + 'padding\n'.repeat(100) + '  42→HIDDEN_SOURCE_FACT',
        ],
        resultId,
    };
    const preview = codeModelOutput(outcome).value;
    assert.ok(preview.length <= 8000);
    assert.match(preview, /BODY_VISIBLE_FACT/);
    assert.match(preview, /INDEX_VISIBLE_FACT/);
    assert.doesNotMatch(preview, /HIDDEN_SOURCE_FACT/);
    const delivered = strings(visibleCodeModeEvidence(outcome)).join('\n');
    assert.match(delivered, /BODY_VISIBLE_FACT/);
    assert.match(delivered, /INDEX_VISIBLE_FACT/);
    assert.doesNotMatch(delivered, /HIDDEN_SOURCE_FACT/);
});

for (const escaped of ['\\', '"', '\u0001', '😀']) {
    test(`a truncated ${JSON.stringify(escaped)} string contributes only displayed complete characters`, () => {
        const path = 'quoted"\\😀.ts';
        const outcome = {
            success: true,
            result: [
                'first.ts\n' + 'x'.repeat(20_000),
                `${path}\n  1→ESCAPED_VISIBLE_FACT\n  2→${escaped.repeat(100)}\n  3→ESCAPED_HIDDEN_FACT`,
            ],
            resultId,
        };
        const preview = codeModelOutput(outcome).value;
        assert.match(preview, /ESCAPED_VISIBLE_FACT/);
        assert.doesNotMatch(preview, /ESCAPED_HIDDEN_FACT/);
        const values = strings(visibleCodeModeEvidence(outcome));
        assert.ok(values.some((value) => value.startsWith(`${path}\n  1→ESCAPED_VISIBLE_FACT\n`)));
        assert.equal(
            values.some((value) => value.includes('ESCAPED_HIDDEN_FACT')),
            false,
        );
    });
}

test('an incomplete object key does not create a partial property or expose its hidden value', () => {
    const key = 'long-key-'.repeat(40);
    const outcome = {
        success: true,
        result: ['x'.repeat(20_000), { path: 'item.ts', [key]: 'HIDDEN_KEY_VALUE' }],
        resultId,
    };
    const preview = codeModelOutput(outcome).value;
    assert.match(preview, /long-key-/);
    assert.doesNotMatch(preview, /HIDDEN_KEY_VALUE/);
    const pending = [visibleCodeModeEvidence(outcome)];

    while (pending.length) {
        const item = pending.pop();

        if (item && typeof item === 'object') {
            for (const [name, value] of Object.entries(item)) {
                assert.equal(name.startsWith('long-key-') && name !== key, false);
                pending.push(value);
            }
        }
    }
});

test('a partially displayed number does not become a different complete value', () => {
    const outcome = {
        success: true,
        result: ['x'.repeat(20_000), { path: 'item.ts', pad: 'a'.repeat(55), count: 123456789012345 }],
        resultId,
    };
    const preview = codeModelOutput(outcome).value;
    assert.match(preview, /"count":123/);
    assert.doesNotMatch(preview, /"count":123456789012345/);
    const visible = visibleCodeModeEvidence(outcome);
    assert.doesNotMatch(JSON.stringify(visible), /"count":/);
    assert.ok(strings(visible).includes('item.ts'), 'the complete path before the partial value retains file identity');
});

test('partial failures expose the displayed diagnostic without hidden error or log suffixes', () => {
    const outcome = {
        success: false,
        result: 'x'.repeat(20_000),
        error: { message: 'VISIBLE_DIAGNOSTIC ' + 'e'.repeat(1000) + 'HIDDEN_ERROR_SUFFIX' },
        logs: ['HIDDEN_LOG_FACT'],
        resultId,
    };
    const preview = codeModelOutput(outcome).value;
    assert.match(preview, /VISIBLE_DIAGNOSTIC/);
    assert.doesNotMatch(preview, /HIDDEN_ERROR_SUFFIX|HIDDEN_LOG_FACT/);
    const visible = strings(visibleCodeModeEvidence(outcome)).join('\n');
    assert.match(visible, /VISIBLE_DIAGNOSTIC/);
    assert.doesNotMatch(visible, /HIDDEN_ERROR_SUFFIX|HIDDEN_LOG_FACT/);
});

test('visible object labels preserve literal special keys without changing object prototypes', () => {
    const result = JSON.parse('{"__proto__":{"path":"source.ts","text":"VISIBLE_LITERAL_KEY_FACT"}}');
    const outcome = { success: true, result: { first: 'x'.repeat(20_000), ...result }, resultId };
    const delivered = visibleCodeModeEvidence(outcome);
    assert.match(JSON.stringify(delivered), /"__proto__":\{"path":"source.ts"/);
    assert.ok(strings(delivered).includes('VISIBLE_LITERAL_KEY_FACT'));
    assert.equal({}.path, undefined);
});

test('deep visible prefixes are bounded by preview size without recursive parser failure', () => {
    let result = 'DEEP_VISIBLE_FACT ' + 'x'.repeat(20_000);
    for (let i = 0; i < 1000; i++) result = [result];
    const outcome = { success: true, result, resultId };
    const preview = codeModelOutput(outcome).value;
    assert.ok(preview.length <= 8000);
    assert.match(preview, /DEEP_VISIBLE_FACT/);
    const values = strings(visibleCodeModeEvidence(outcome));
    assert.ok(values.some((value) => value.startsWith('DEEP_VISIBLE_FACT ')));
    assert.ok(values.reduce((sum, value) => sum + value.length, 0) <= 8000);
});

test('a malformed post-hook value grants no additional delivered-evidence credit', () => {
    const circular = { success: true };
    circular.result = circular;
    assert.equal(visibleCodeModeEvidence(circular), undefined);
    assert.equal(visibleCodeModeEvidence(null), undefined);
});

test('an open array is marked incomplete while its closed object child stays complete', () => {
    const child = { path: 'a.ts', token: 'KNOWN', pad: 'p'.repeat(45) };
    const outcome = { success: true, result: ['x'.repeat(20000), [child, 123456789012345, 'x'.repeat(500)]], resultId };
    const evidence = visibleCodeModeEvidence(outcome);
    const pending = [evidence.value];
    let found = false;

    while (pending.length) {
        const value = pending.pop();
        if (!value || typeof value !== 'object') continue;

        if (Array.isArray(value) && value[0]?.path === 'a.ts') {
            assert.equal(evidence.partialContainers.has(value), true);
            assert.equal(evidence.partialContainers.has(value[0]), false);
            found = true;
        }

        pending.push(...Object.values(value));
    }

    assert.equal(found, true);
});
