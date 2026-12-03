// Unit tests of the nesting limit: how deep a subagent's run is, as read from the chain of subagents that led to it.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RequestContext } from '@mastra/core/request-context';
import {
    MAX_SUBAGENT_DEPTH,
    contextWithin,
    mayDelegate,
    subagentChain,
    subagentDepth,
} from '../dist/runtime/subagent-depth.js';

const link = (id) => ({ id, name: id.toUpperCase() });

describe('the depth of a subagent run', () => {
    it('is one for the first subagent, which Mastra starts without leaving a link', () => {
        const first = new RequestContext();
        assert.equal(subagentDepth(first), 1);
        assert.equal(mayDelegate(first), true);
        assert.deepEqual(subagentChain(first), []);
        // The same for a plain copy of a context, which is what some of Mastra's hooks hand around.
        assert.equal(subagentDepth({ controller: {} }), 1);
        assert.equal(subagentDepth(undefined), 1);
    });

    it(`grows by one with every nested start, and may not delegate at ${MAX_SUBAGENT_DEPTH}`, () => {
        const a = new RequestContext();
        const b = contextWithin(a, link('a'));
        const c = contextWithin(b, link('b'));
        assert.deepEqual(
            [a, b, c].map((context) => subagentDepth(context)),
            [1, 2, 3],
        );
        assert.deepEqual(
            [a, b, c].map((context) => mayDelegate(context)),
            [true, true, false],
        );
        assert.deepEqual(subagentChain(c), [link('a'), link('b')]);
    });

    it('leaves the starter where it was, with everything else it holds', () => {
        const a = new RequestContext([
            ['controller', { sessionId: 's' }],
            ['htpSubagent', { id: 'agent:a' }],
        ]);
        const b = contextWithin(a, link('a'));
        assert.deepEqual(subagentChain(a), [], 'the starter stays at its own depth');
        assert.equal(b.get('controller').sessionId, 's');
        assert.equal(b.get('htpSubagent').id, 'agent:a');
    });
});
