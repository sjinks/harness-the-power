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
export const CONTINUATION_PROMPT =
    'Continue working on the outstanding request using the existing conversation history and pending work. Proceed within the existing permissions.';
export const TOKEN_BUDGET_EXPLANATION =
    'Token budgets accumulate input and output across model calls, including repeated and cached input. This is not context-window occupancy.';

export function currentRunStop(snapshot?: RunStatusSnapshot | null): RunStop | undefined {
    if (snapshot?.current?.state !== 'stopped') {
        return undefined;
    }
    return snapshot.stops.find((stop) => stop.id === snapshot.current?.id);
}
