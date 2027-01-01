import assert from 'node:assert/strict';
import test from 'node:test';
import { promptCacheDiagnostics } from '../dist/runtime/prompt-cache-diagnostics.js';

const system = { role: 'system', content: 'Private instruction fixture' };
const user = { role: 'user', content: 'Private user fixture' };
const state = { role: 'user', content: '<state>Private state fixture</state>' };
const tools = [{ name: 'read', parameters: { fixture: 'Private schema fixture' } }];

function span(index, input, attributes = {}, scope = 'thread') {
    return {
        spanId: `span-${index}`,
        spanType: 'model_inference',
        startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
        resourceId: 'resource',
        threadId: scope,
        input,
        attributes: { model: 'fixture', provider: 'fixture', tools, ...attributes },
    };
}

test('compares consecutive recorded prefixes and individual prompt components, using only inference usage', () => {
    const first = span(0, [system, user], { usage: { inputTokens: 100, inputDetails: { cacheRead: 80 } } });
    const second = span(1, [system, user, state], { usage: { inputTokens: 120, inputDetails: { cacheRead: 0 } } });
    const third = span(2, [{ ...system, content: 'Changed instruction fixture' }, user, state], { tools: [] });
    const rows = promptCacheDiagnostics([
        { traceId: 'trace', spans: [third, second, first, { ...first, spanType: 'model_step' }] },
    ]);

    assert.equal(rows.length, 3);
    assert.equal(rows[0].cacheHitRatio, 0.8);
    assert.equal(rows[1].cacheHitRatio, 0);
    assert.equal(rows[1].cachedInputTokens, 0);
    assert.deepEqual(rows[1].commonPrefix, {
        messages: 2,
        messageBytes: Buffer.byteLength(JSON.stringify(system)) + Buffer.byteLength(JSON.stringify(user)),
    });
    assert.deepEqual(rows[1].changes, {
        model: 'unchanged',
        input: 'changed',
        system: 'unchanged',
        tools: 'unchanged',
        stateSignalCandidates: 'changed',
    });
    assert.equal(rows[2].commonPrefix.messages, 0);
    assert.equal(
        rows[2].commonPrefix.firstDifferingMessagePrefixBytes,
        Buffer.byteLength('{"role":"system","content":"'),
    );
    assert.equal(rows[2].changes.system, 'changed');
    assert.equal(rows[2].changes.tools, 'changed');
    assert.equal(rows[2].cacheHitRatio, undefined);
    assert.doesNotMatch(JSON.stringify(rows), /Private|Changed instruction/);
});

test('missing usage and truncated or unavailable request previews are unknown, not zero or an unchanged prefix', () => {
    const rows = promptCacheDiagnostics([
        {
            traceId: 'trace',
            spans: [
                span(0, [system], { usage: { inputTokens: 12, cachedInputTokens: 6 } }),
                span(1, null, { tools: undefined, usage: { inputTokens: 10, inputDetails: { cacheRead: 11 } } }),
                span(2, [system], {}, 'another-thread'),
            ],
        },
    ]);

    assert.equal(rows[0].cacheHitRatio, 0.5);
    assert.equal(rows[1].cacheHitRatio, undefined);
    assert.equal(rows[1].commonPrefix, undefined);
    assert.equal(rows[1].changes.input, 'unknown');
    assert.equal(rows[1].changes.tools, 'unknown');
    assert.equal(rows[2].previous, undefined);
    assert.equal(rows[2].cachedInputTokens, undefined);
});

test('tool names without recorded schemas cannot establish schema stability', () => {
    const rows = promptCacheDiagnostics([
        {
            traceId: 'trace',
            spans: [
                span(0, [system], { tools: [{ type: 'provider', name: 'search', id: 'fixture.search' }] }),
                span(1, [system], { tools: [{ type: 'function', name: 'read' }] }),
                span(2, [system], { tools: [{ type: 'function', name: 'read' }] }),
            ],
        },
    ]);

    assert.equal(rows[0].toolSchemasComplete, true);
    assert.equal(rows[1].toolSchemasComplete, false);
    assert.equal(rows[2].changes.tools, 'unknown');
    assert.equal(rows[2].tools.fingerprint, rows[1].tools.fingerprint);
});

test('same-second inferences retain millisecond order for Date and ISO-string timestamps', () => {
    const early = { ...span(0, [user]), startedAt: new Date('2026-01-01T00:00:00.100Z') };
    const middle = { ...span(1, [user, state]), startedAt: '2026-01-01T00:00:00.500Z' };
    const late = { ...span(2, [user, state, system]), startedAt: new Date('2026-01-01T00:00:00.900Z') };
    const rows = promptCacheDiagnostics([
        { traceId: 'late', spans: [late] },
        { traceId: 'middle', spans: [middle] },
        { traceId: 'early', spans: [early] },
    ]);

    assert.deepEqual(
        rows.map((row) => row.spanId),
        ['span-0', 'span-1', 'span-2'],
    );
    assert.deepEqual(
        rows.map((row) => row.startedAt),
        ['2026-01-01T00:00:00.100Z', '2026-01-01T00:00:00.500Z', '2026-01-01T00:00:00.900Z'],
    );
    assert.equal(rows[0].previous, undefined);
    assert.deepEqual(rows[1].previous, { traceId: 'early', spanId: 'span-0' });
    assert.deepEqual(rows[2].previous, { traceId: 'middle', spanId: 'span-1' });
    assert.equal(rows[1].commonPrefix.messages, 1);
    assert.equal(rows[2].commonPrefix.messages, 2);
    assert.equal(rows[1].changes.stateSignalCandidates, 'changed');
    assert.equal(rows[2].changes.stateSignalCandidates, 'unchanged');
});

test('serializer array markers do not count as common messages or partial-message bytes', () => {
    // Each recorded message is exactly 29 UTF-8 bytes; array separators are not part of this metric.
    const messages = Array.from({ length: 50 }, () => ({ role: 'user', content: 'x' }));
    const rows = promptCacheDiagnostics([
        {
            traceId: 'trace',
            spans: [
                span(0, [...messages, '[…10 more items]']),
                span(1, [...messages, '[…10 more items]']),
                span(2, [...messages, '[…11 more items]']),
            ],
        },
    ]);

    assert.deepEqual(rows[1].commonPrefix, { messages: 50, messageBytes: 1450 });
    assert.deepEqual(rows[2].commonPrefix, { messages: 50, messageBytes: 1450 });
    assert.equal(rows[1].changes.input, 'unchanged');
    assert.equal(rows[2].changes.input, 'changed', 'raw preview fingerprints still include serializer metadata');
});

test('unknown preview entries stop prefix evidence instead of bridging to later messages', () => {
    const known = { role: 'user', content: 'x' };

    for (const unknown of ['[…10 more items]', null, 0, {}, [], { role: 'user' }, { role: 'invalid', content: 'x' }]) {
        const rows = promptCacheDiagnostics([
            {
                traceId: 'trace',
                spans: [span(0, [known, unknown, known]), span(1, [known, unknown, known])],
            },
        ]);

        assert.deepEqual(rows[1].commonPrefix, { messages: 1, messageBytes: 29 }, JSON.stringify(unknown));
    }

    const markerOnly = promptCacheDiagnostics([
        {
            traceId: 'trace',
            spans: [span(0, ['[…10 more items]']), span(1, ['[…10 more items]'])],
        },
    ]);

    assert.deepEqual(markerOnly[1].commonPrefix, { messages: 0, messageBytes: 0 });
});
