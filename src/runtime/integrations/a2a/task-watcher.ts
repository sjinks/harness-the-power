import type { AgentControllerEvent, Session } from '@mastra/core/agent-controller';
import type { IntegrationWorkspaceSessions } from '../workspace-sessions.js';
import { A2A_LIMITS, type A2aTaskState } from './ledger.js';

export interface Watcher {
    unsubscribe: () => void;
    session: Session;
    workspacePath: string;
    answer: string;
    assistantMessageId?: string;
    truncated: boolean;
    ended: boolean;
    reconciliation?: symbol;
    nativeRunId?: string;
    nativeStarted: boolean;
    generation: number;
    dispatchGeneration: number;
}

// The service owns the durable write queue, task transitions and failure handling.
interface WatchedTask {
    runStatus: () => ReturnType<IntegrationWorkspaceSessions['runStatus']>;
    transition: (state: A2aTaskState, message: string) => Promise<void>;
    update: (state: A2aTaskState, message: string, output?: string) => Promise<void>;
    write: (action: () => Promise<void>) => Promise<void>;
    background: (write: Promise<void>) => void;
}

function acceptRunStart(watcher: Watcher, task: WatchedTask): boolean {
    const nativeRunId = watcher.session.run.getRunId();
    const sameRun = typeof nativeRunId === 'string' && nativeRunId === watcher.nativeRunId;

    if (!watcher.nativeStarted) {
        // The watcher is installed before handoff; only the first start owns the new native ID.
        watcher.nativeStarted = true;
        watcher.nativeRunId = nativeRunId ?? undefined;
        watcher.generation++;
    } else if (!sameRun) {
        // Ownership survives reconciliation: unknown or different runs must never be adopted.
        watcher.generation++;
        watcher.ended = true;
        task.background(
            task.transition(
                'failed',
                'A different or unidentified local run started. This task will not adopt its output.',
            ),
        );

        return false;
    }

    return true;
}

function isTerminalError(watcher: Watcher, event: Extract<AgentControllerEvent, { type: 'error' }>): boolean {
    let retryable = event.retryable;
    let error: unknown = event.error;
    const seen = new Set<object>();

    while (retryable === undefined && error && typeof error === 'object' && !seen.has(error)) {
        seen.add(error);

        if ('isRetryable' in error && typeof error.isRetryable === 'boolean') {
            retryable = error.isRetryable;
        }

        error = 'cause' in error ? error.cause : undefined;
    }

    return (
        event.finishReason === 'tripwire' ||
        retryable === false ||
        (!watcher.session.run.isRunning() && retryable !== true)
    );
}

function reconcileTask(
    watcher: Watcher,
    event: Extract<AgentControllerEvent, { type: 'agent_end' | 'error' }>,
    task: WatchedTask,
    continuing: boolean,
    terminalError: boolean,
): void {
    const answer = watcher.answer;
    const truncated = watcher.truncated;
    const generation = watcher.generation;
    const reconciliation = Symbol();

    watcher.reconciliation = reconciliation;
    // runStatus reads after the journal's queued event write; native agent_end alone is insufficient.
    task.background(
        task.write(async () => {
            let status;

            try {
                status = await task.runStatus();
            } catch {
                await task.update('failed', 'The local session status is unavailable. This task will not be replayed.');

                return;
            }

            if (watcher.generation !== generation) {
                await task.update(
                    'failed',
                    'A new local run started before this task completion could be confirmed. It was not replayed.',
                );

                return;
            }

            const state = status.current?.state;

            if (state === 'complete') {
                // A retry or suspension may have produced its answer while runStatus was pending.
                const completedAnswer = continuing ? watcher.answer : answer;
                const completedTruncated = continuing ? watcher.truncated : truncated;

                await task.update(
                    'completed',
                    completedTruncated
                        ? 'Task completed. Output was truncated to the configured limit.'
                        : 'Task completed.',
                    completedAnswer,
                );
            } else if (state === 'stopped') {
                const stop = status.stops.find((candidate) => candidate.id === status.current?.id);

                await task.update(
                    stop?.kind === 'cancelled' ? 'canceled' : 'failed',
                    stop?.kind === 'interrupted'
                        ? 'Execution was interrupted. It was not replayed.'
                        : 'Execution stopped before confirmed completion. Inspect its session locally.',
                );
            } else if (
                state === 'suspended' ||
                watcher.session.approval.isArmed() ||
                watcher.session.suspensions.hasPending()
            ) {
                // This end event paused the existing task rather than finishing it.
                // Keep the generation guard above: a newer local run must never be adopted.
                if (watcher.reconciliation === reconciliation) {
                    watcher.reconciliation = undefined;
                    watcher.ended = false;
                }

                await task.update('input-required', 'Local approval or input is required in Harness the Power.');
            } else if (terminalError || (event.type === 'agent_end' && event.reason !== 'suspended')) {
                await task.update(
                    'failed',
                    'Execution ended without a durable completion status. It was not replayed.',
                );
            } else if (watcher.reconciliation === reconciliation) {
                watcher.reconciliation = undefined;
                watcher.ended = false;
            }
        }),
    );
}

export function handleWatcherEvent(watcher: Watcher, event: AgentControllerEvent, task: WatchedTask): void {
    if (event.type === 'agent_start' && !acceptRunStart(watcher, task)) {
        return;
    }

    if (watcher.ended) {
        return;
    }

    const terminalError = event.type === 'error' && isTerminalError(watcher, event);
    const continuing =
        (event.type === 'error' && !terminalError) || (event.type === 'agent_end' && event.reason === 'suspended');

    if (event.type === 'agent_end' || event.type === 'error') {
        // Retry and suspension can continue in the same native run during the status read.
        // Collection remains bounded, and agent_start quarantines any newer run synchronously.
        watcher.ended = !continuing;
    }

    if (event.type === 'message_start' && event.message.role === 'assistant') {
        watcher.assistantMessageId = event.message.id;
        watcher.answer = '';
        watcher.truncated = false;
    } else if (
        event.type === 'message_update' &&
        event.id === watcher.assistantMessageId &&
        event.event.type === 'text-delta'
    ) {
        const available = A2A_LIMITS.outputCharacters - watcher.answer.length;

        watcher.answer += event.event.delta.slice(0, available);
        watcher.truncated ||= event.event.delta.length > available;
    } else if (event.type === 'tool_approval_required' || event.type === 'tool_suspended') {
        task.background(task.transition('input-required', 'Local approval or input is required in Harness the Power.'));
    } else if (event.type === 'agent_end' || event.type === 'error') {
        reconcileTask(watcher, event, task, continuing, terminalError);
    } else if (event.type === 'agent_start' || event.type === 'tool_start' || event.type === 'tool_end') {
        if (!watcher.session.approval.isArmed() && !watcher.session.suspensions.hasPending()) {
            task.background(task.transition('working', 'Task is working.'));
        }
    }
}
