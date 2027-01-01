import assert from 'node:assert/strict';
import test from 'node:test';
import { ReadReuseProcessor } from '../dist/runtime/read-reuse.js';

const processor = new ReadReuseProcessor();
const body = `sample.ts\n  1→const answer = 42;\n  2→export { answer };\n  3→// ${'Known file contents. '.repeat(30)}`;
const read = (id, path = 'sample.ts', value = body, output = { type: 'text', value }) => [
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: id, toolName: 'view', input: { path } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: id, toolName: 'view', output }] },
];
const project = (prompt) => processor.processLLMRequest({ prompt })?.prompt ?? prompt;

test('later exact reads reuse the earlier full body without rewriting history or an appended prefix', () => {
    const first = [{ role: 'system', content: 'Rules' }, ...read('first'), ...read('second')];
    const original = structuredClone(first);
    const output = project(first);
    assert.equal(output[2].content[0].output.value, body);
    assert.match(output[4].content[0].output.value, /earlier tool call "first"/);
    assert.equal(output[4].content[0].toolCallId, 'second');
    assert.equal(output[4].content[0].output.value.includes('const answer = 42'), false);
    assert.ok(output[4].content[0].output.value.length < body.length, 'projection must actually shrink the payload');
    assert.deepEqual(first, original);
    const extended = project([...first, ...read('third')]);
    assert.deepEqual(
        extended.slice(0, output.length),
        output,
        'appending reads preserves the already projected prefix',
    );
    assert.deepEqual(project(output), output, 'projection is idempotent');
});

test('changed content, another path, unsupported output and ambiguous call IDs stay fully visible', () => {
    const changed = body.replace('42', '43');
    const cases = [
        [...read('a'), ...read('b', 'sample.ts', changed)],
        [...read('a'), ...read('b', 'other.ts')],
        [...read('a'), ...read('b', 'sample.ts', body, { type: 'json', value: body })],
        [...read('a', 'sample.ts', 'File not found'), ...read('b', 'sample.ts', 'File not found')],
        [...read('same'), ...read('same')],
        [...read('a', 'sample.ts', '1→tiny'), ...read('b', 'sample.ts', '1→tiny')],
    ];

    for (const prompt of cases) assert.deepEqual(project(prompt), prompt);
});

test('a new user segment or missing reference never produces a dangling reuse marker', () => {
    const prompt = [
        ...read('old'),
        { role: 'user', content: [{ type: 'text', text: 'Read it again.' }] },
        ...read('fresh'),
    ];

    assert.deepEqual(project(prompt), prompt);
    assert.deepEqual(project(read('fresh')), read('fresh'), 'compaction can remove the earlier copy');
    const unknown = read('fresh')[1];
    assert.deepEqual(project([unknown, structuredClone(unknown)]), [unknown, unknown]);
});

test('reference eviction preserves full content rather than pointing outside the bounded index', () => {
    const prompt = Array.from({ length: 257 }, (_, i) => read(`read-${i}`, `file-${i}.ts`)).flat();
    prompt.push(...read('again', 'file-0.ts'));
    assert.equal(project(prompt).at(-1).content[0].output.value, body);
});
