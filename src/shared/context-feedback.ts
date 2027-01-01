import type { ContextWindowUsage } from './context-window.js';

export interface CompactionFeedback {
    phase: 'observing' | 'reflecting' | 'complete' | 'failed';
    cycleId: string;
    observationCycleId?: string;
    error?: string;
}

interface CompactionEvent {
    type: string;
    cycleId: string;
    error?: string;
}

/** A late terminal event from an older cycle must not hide a newer compaction. */
export function compactionFeedback(
    current: CompactionFeedback | undefined,
    event: CompactionEvent,
): CompactionFeedback | undefined {
    if (event.type === 'om_observation_start' || event.type === 'om_reflection_start') {
        return {
            phase: event.type === 'om_observation_start' ? 'observing' : 'reflecting',
            cycleId: event.cycleId,
            ...(event.type === 'om_reflection_start' && current?.phase === 'observing'
                ? { observationCycleId: current.cycleId }
                : {}),
        };
    }

    if (event.type === 'om_observation_failed' && current?.observationCycleId === event.cycleId) {
        return { phase: 'failed', cycleId: event.cycleId, error: event.error };
    }

    if (event.type === 'om_activation' && (current?.phase === 'complete' || current?.phase === 'failed')) {
        return { phase: 'complete', cycleId: event.cycleId };
    }

    if (current && current.cycleId !== 'restored' && current.cycleId !== event.cycleId) {
        return current;
    }

    if (event.type === 'om_observation_end' || event.type === 'om_reflection_end' || event.type === 'om_activation') {
        return {
            phase: 'complete',
            cycleId: event.cycleId,
            ...(current?.observationCycleId ? { observationCycleId: current.observationCycleId } : {}),
        };
    }

    if (event.type === 'om_observation_failed' || event.type === 'om_reflection_failed') {
        return { phase: 'failed', cycleId: event.cycleId, error: event.error };
    }

    return current;
}

/** Native memory counts are estimates of retained context, never accumulated billing usage. */
export function contextWindowPercent(usage: ContextWindowUsage): number {
    const budget = usage.workingContextTokens ?? usage.contextWindowTokens;

    if (budget <= 0) {
        return 0;
    }

    return Math.max(0, (usage.estimatedTokens / budget) * 100);
}
