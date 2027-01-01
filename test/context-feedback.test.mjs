import assert from 'node:assert/strict';
import test from 'node:test';
import { compactionFeedback, contextWindowPercent } from '../dist/shared/context-feedback.js';

test('compaction feedback distinguishes active observation, reflection, completion and failure', () => {
    const observing = compactionFeedback(undefined, { type: 'om_observation_start', cycleId: 'observe' });
    assert.deepEqual(observing, { phase: 'observing', cycleId: 'observe' });
    assert.deepEqual(compactionFeedback(observing, { type: 'om_observation_end', cycleId: 'observe' }), {
        phase: 'complete',
        cycleId: 'observe',
    });
    const reflecting = compactionFeedback(observing, { type: 'om_reflection_start', cycleId: 'reflect' });
    assert.deepEqual(reflecting, { phase: 'reflecting', cycleId: 'reflect', observationCycleId: 'observe' });
    assert.deepEqual(
        compactionFeedback(reflecting, {
            type: 'om_reflection_failed',
            cycleId: 'reflect',
            error: 'Provider unavailable',
        }),
        { phase: 'failed', cycleId: 'reflect', error: 'Provider unavailable' },
    );
});

test('an enclosing observation failure replaces successful reflection feedback', () => {
    let feedback;

    for (const event of [
        { type: 'om_observation_start', cycleId: 'observe' },
        { type: 'om_reflection_start', cycleId: 'reflect' },
        { type: 'om_reflection_end', cycleId: 'reflect' },
    ]) {
        feedback = compactionFeedback(feedback, event);
    }

    feedback = compactionFeedback(feedback, {
        type: 'om_observation_failed',
        cycleId: 'unrelated',
        error: 'Stale failure',
    });
    assert.equal(feedback.phase, 'complete');
    feedback = compactionFeedback(feedback, {
        type: 'om_observation_failed',
        cycleId: 'observe',
        error: 'Observation commit failed',
    });
    assert.equal(feedback.phase, 'failed');
    assert.equal(feedback.error, 'Observation commit failed');
});

test('a new observation discards the previous reflection and enclosing observation IDs', () => {
    let feedback;

    for (const event of [
        { type: 'om_observation_start', cycleId: 'old-observe' },
        { type: 'om_reflection_start', cycleId: 'old-reflect' },
        { type: 'om_reflection_end', cycleId: 'old-reflect' },
        { type: 'om_observation_start', cycleId: 'new-observe' },
    ]) {
        feedback = compactionFeedback(feedback, event);
    }

    for (const cycleId of ['old-observe', 'old-reflect']) {
        for (const type of ['om_observation_failed', 'om_reflection_end', 'om_activation']) {
            feedback = compactionFeedback(feedback, { type, cycleId, error: 'Stale failure' });
            assert.deepEqual(feedback, { phase: 'observing', cycleId: 'new-observe' });
        }
    }
});

test('an enclosing observation success does not clear a reflection failure', () => {
    let feedback;

    for (const event of [
        { type: 'om_observation_start', cycleId: 'observe' },
        { type: 'om_reflection_start', cycleId: 'reflect' },
        { type: 'om_reflection_failed', cycleId: 'reflect', error: 'Reflection failed' },
        { type: 'om_observation_end', cycleId: 'observe' },
    ]) {
        feedback = compactionFeedback(feedback, event);
    }

    assert.equal(feedback.phase, 'failed');
    assert.equal(feedback.error, 'Reflection failed');
});

test('a terminal event from an older cycle cannot hide the current compaction', () => {
    const current = { phase: 'reflecting', cycleId: 'current' };

    for (const type of ['om_observation_end', 'om_observation_failed', 'om_activation']) {
        assert.deepEqual(compactionFeedback(current, { type, cycleId: 'old' }), {
            phase: 'reflecting',
            cycleId: 'current',
        });
    }
});

test('a subscriber joining at compaction completion still gets completion feedback', () => {
    assert.deepEqual(compactionFeedback(undefined, { type: 'om_observation_end', cycleId: 'joined' }), {
        phase: 'complete',
        cycleId: 'joined',
    });
});

test('activating newly buffered context replaces feedback from a finished operation', () => {
    assert.deepEqual(
        compactionFeedback(
            { phase: 'failed', cycleId: 'old' },
            {
                type: 'om_activation',
                cycleId: 'new',
            },
        ),
        { phase: 'complete', cycleId: 'new' },
    );
});

test('a restored active operation without its cycle ID can complete when its terminal event arrives', () => {
    assert.deepEqual(
        compactionFeedback(
            { phase: 'observing', cycleId: 'restored' },
            {
                type: 'om_observation_end',
                cycleId: 'actual-cycle',
            },
        ),
        { phase: 'complete', cycleId: 'actual-cycle' },
    );
});

test('context usage is retained tokens divided by the full window, including over-capacity estimates', () => {
    // Neither cumulative billing tokens nor the automatic-compaction threshold is the context window.
    assert.equal(
        contextWindowPercent({ estimatedTokens: 4_000, contextWindowTokens: 32_000, compactionThresholdTokens: 8_000 }),
        12.5,
    );
    assert.equal(contextWindowPercent({ estimatedTokens: 40_000, contextWindowTokens: 32_000 }), 125);
    assert.equal(contextWindowPercent({ estimatedTokens: 0, contextWindowTokens: 32_000 }), 0);
    assert.equal(contextWindowPercent({ estimatedTokens: 100, contextWindowTokens: 0 }), 0);
});

test('context usage reports the effective working budget while preserving model-capacity fallback', () => {
    assert.equal(
        contextWindowPercent({ estimatedTokens: 30_000, contextWindowTokens: 1_000_000, workingContextTokens: 60_000 }),
        50,
    );
    assert.equal(
        contextWindowPercent({ estimatedTokens: 75_000, contextWindowTokens: 1_000_000, workingContextTokens: 60_000 }),
        125,
    );
    assert.equal(
        contextWindowPercent({ estimatedTokens: 8_000, contextWindowTokens: 32_000, workingContextTokens: null }),
        25,
    );
});
