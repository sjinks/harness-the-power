import type { HandoffOffer } from './handoff.js';

export type RunStopKind = 'paused' | 'cancelled' | 'failed' | 'interrupted';

export interface RunStop {
    id: string;
    kind: RunStopKind;
    reason: string;
    stoppedAt: string;
    recoverable: boolean;
}

export interface RunLifecycle {
    id: string;
    runtimeId: string;
    startedAt: string;
    modeId?: string;
    handoff?: HandoffOffer;
    state: 'running' | 'complete' | 'suspended' | 'stopped';
    lastError?: { message: string; recoverable: boolean };
    requestedStop?: { kind: RunStopKind; reason: string };
}

export interface RunStatusSnapshot {
    version: 1;
    current: RunLifecycle | null;
    stops: RunStop[];
}

export const RUN_STATUS_KEY = 'htpRunStatus';
export { CONTINUATION_PROMPT } from '../runtime/prompts/guidance.js';
export const TOKEN_BUDGET_EXPLANATION =
    'Token budgets accumulate input and output across model calls, including repeated and cached input. This is not context-window occupancy.';

export function currentRunStop(snapshot?: RunStatusSnapshot | null): RunStop | undefined {
    if (snapshot?.current?.state !== 'stopped') {
        return undefined;
    }

    return snapshot.stops.find((stop) => stop.id === snapshot.current?.id);
}

export function orderRunTimeline<T extends { createdAt: Date }, Entry extends { at: number } = never>(
    messages: readonly T[],
    stops: readonly RunStop[],
    extraEntries: readonly Entry[] = [],
) {
    return [
        ...messages.map((message) => ({ kind: 'message' as const, at: message.createdAt.getTime(), message })),
        ...stops.map((stop) => ({ kind: 'stop' as const, at: new Date(stop.stoppedAt).getTime(), stop })),
        ...extraEntries,
    ].sort((left, right) => {
        const leftTime = Number.isFinite(left.at) ? left.at : Number.POSITIVE_INFINITY;
        const rightTime = Number.isFinite(right.at) ? right.at : Number.POSITIVE_INFINITY;

        return leftTime - rightTime;
    });
}
