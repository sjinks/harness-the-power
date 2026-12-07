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
