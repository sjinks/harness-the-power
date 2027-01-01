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

test('large source catalogs are traversed per preparation, not per serialized line', (t) => {
    let inspected = 0;
    let trimmed = 0;
    const trim = String.prototype.trim;

    String.prototype.trim = function () {
        trimmed++;

        return Reflect.apply(trim, this, []);
    };

    t.after(() => {
        String.prototype.trim = trim;
    });
    class ObservedPaths extends Set {
        *[Symbol.iterator]() {
            for (const path of super[Symbol.iterator]()) {
                inspected++;
                yield path;
            }
        }
    }
    const paths = new ObservedPaths(Array.from({ length: 4095 }, (_, i) => `unused-${i}.ts`));
    paths.add('a.ts');
    const source =
        '  a.ts (1500 lines)  \n' +
        Array.from({ length: 1500 }, (_, i) => `${i + 1}→PAGE_FACT_${i + 1} ${'x'.repeat(70)}`).join('\n');
    const text = JSON.stringify({ success: true, result: source });
    const offset = text.indexOf('1→PAGE_FACT_1 ');
    const page = { offset, text: text.slice(offset, offset + 6000), totalCharacters: text.length };
    const index = new CodePageEvidenceIndex(text);
    const read = () => {
        inspected = 0;
        trimmed = 0;
        const evidence = index.read(page, paths);
        assert.deepEqual(evidence.lines[0], { path: 'a.ts', number: 1, text: `PAGE_FACT_1 ${'x'.repeat(70)}` });
        assert.ok(evidence.lines.length > 1);
        assert.ok(inspected <= paths.size * 4, 'catalog work is bounded by catalog size, not line count');
        assert.ok(trimmed <= 1501, 'each decoded line is trimmed at most once');
    };

    read();
    read(); // An unchanged catalog must keep the prepared index.
    paths.delete('unused-0.ts');
    paths.add('new-source.ts');
    read(); // A same-sized catalog change must rebuild without a per-line scan.
});

test('header lookup preserves exact and metadata matches in catalog order', () => {
    for (const [paths, expected] of [
        [new Set(['a', 'a (part)']), 'a'],
        [new Set(['a (part)', 'a']), 'a (part)'],
    ]) {
        const text = JSON.stringify({ result: '  a (part)  \n1→HEADER_FACT\n' });
        const evidence = new CodePageEvidenceIndex(text).read({ offset: 0, text, totalCharacters: text.length }, paths);
        assert.deepEqual(evidence.lines, [{ path: expected, number: 1, text: 'HEADER_FACT' }]);
    }

    const text = JSON.stringify({ result: 'a.ts.extra\n1→UNLABELLED_FACT\n' });
    assert.deepEqual(
        new CodePageEvidenceIndex(text).read({ offset: 0, text, totalCharacters: text.length }, new Set(['a.ts']))
            .lines,
        [],
        'a plain path prefix is not a source header',
    );
});

test('cache-hit nested pages skip covered values before JSON parsing', (t) => {
    const text = '{"result":' + '['.repeat(1000) + '"NESTED_FACT"' + ']'.repeat(1000) + '}';
    const page = { offset: 0, text, totalCharacters: text.length };
    const index = new CodePageEvidenceIndex(text);
    index.read(page, new Set()); // Measure the warm page, independently of preparation.
    let parsedCharacters = 0;
    const parse = JSON.parse;

    JSON.parse = function (input, ...args) {
        parsedCharacters += input.length;

        return Reflect.apply(parse, JSON, [input, ...args]);
    };

    t.after(() => {
        JSON.parse = parse;
    });
    const evidence = index.read(page, new Set());
    assert.equal(evidence.fragments.length, 1);
    assert.equal(JSON.stringify(evidence.fragments[0].value), text);
    assert.ok(parsedCharacters <= text.length * 2, 'parse volume stays proportional to the visible page');
});

test('covered containers retain complete source lines without duplicating fragments', () => {
    const text = JSON.stringify({ result: { 'a.ts': ['1→COVERED_FACT\n2→SECOND_FACT\n'] } });
    const evidence = new CodePageEvidenceIndex(text).read(
        { offset: 0, text, totalCharacters: text.length },
        new Set(['a.ts']),
    );

    assert.deepEqual(evidence.lines, [
        { path: 'a.ts', number: 1, text: 'COVERED_FACT' },
        { path: 'a.ts', number: 2, text: 'SECOND_FACT' },
    ]);
    assert.equal(evidence.fragments.length, 1);
    assert.equal(JSON.stringify(evidence.fragments[0].value), text);
});
