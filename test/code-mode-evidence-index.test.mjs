import assert from 'node:assert/strict';
import test from 'node:test';
import { CodePageEvidenceIndex } from '../dist/runtime/code-mode-output.js';

test('an indexed result refreshes source associations when the fetched path catalog changes', () => {
    const text = JSON.stringify({ success: true, result: { 'a.ts': '1→CATALOG_FACT\n' + 'x'.repeat(10_000) } });
    const offset = text.indexOf('1→CATALOG_FACT');
    const page = { offset, text: text.slice(offset, offset + 6000), totalCharacters: text.length };
    const index = new CodePageEvidenceIndex(text);
    assert.deepEqual(index.read(page, new Set()).lines, []);
    assert.deepEqual(index.read(page, new Set(['a.ts'])).lines, [{ path: 'a.ts', number: 1, text: 'CATALOG_FACT' }]);
    assert.deepEqual(index.read(page, new Set()).lines, [], 'old path associations must not survive a new catalog');
});
