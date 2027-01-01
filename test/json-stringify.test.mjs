import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stringifyJson } from '../dist/runtime/util.js';

test('JSON serialization preserves undefined results for unsupported top-level values', () => {
    for (const value of [undefined, () => {}, Symbol('value'), { toJSON: () => undefined }]) {
        assert.equal(stringifyJson(value), undefined);
    }

    assert.equal(stringifyJson({ value: 1 }, null, 2), '{\n  "value": 1\n}');
});

test('JSON serialization still reports circular input', () => {
    const value = {};
    value.self = value;
    assert.throws(() => stringifyJson(value), TypeError);
});
