import { randomUUID } from 'node:crypto';
import type { AgentControllerEvent, AgentControllerRequestContext, Session } from '@mastra/core/agent-controller';
import { z } from 'zod';
import { RUN_STATUS_KEY, type RunLifecycle, type RunStatusSnapshot, type RunStopKind } from '../shared/run-status.js';
import type { HandoffOffer } from '../shared/handoff.js';
import { handoffOfferSchema } from './handoff.js';

/** A marker from another process cannot represent a still-running local execution. */
const RUNTIME_ID = randomUUID();
const stopKind = z.enum(['paused', 'cancelled', 'failed', 'interrupted']);
const statusSchema: z.ZodType<RunStatusSnapshot> = z.object({
    version: z.literal(1),
    current: z
        .object({
            id: z.string(),
            runtimeId: z.string(),
            startedAt: z.string(),
            modeId: z.string().optional(),
            handoff: handoffOfferSchema.optional(),
            state: z.enum(['running', 'complete', 'suspended', 'stopped']),
            lastError: z.object({ message: z.string(), recoverable: z.boolean() }).optional(),
            requestedStop: z.object({ kind: stopKind, reason: z.string() }).optional(),
        })
        .nullable(),
    stops: z.array(
        z.object({
            id: z.string(),
            kind: stopKind,
            reason: z.string(),
            stoppedAt: z.string(),
            recoverable: z.boolean(),
        }),
    ),
});

function emptyStatus(): RunStatusSnapshot {
    return { version: 1, current: null, stops: [] };
}

function finish(snapshot: RunStatusSnapshot, kind: RunStopKind, reason: string, recoverable = true): void {
    const current = snapshot.current;

    if (!current) {
        return;
    }

    current.state = 'stopped';
    const existing = snapshot.stops.findIndex((stop) => stop.id === current.id);
    const stop = {
        id: current.id,
        kind,
        reason,
        recoverable,
        stoppedAt: snapshot.stops[existing]?.stoppedAt ?? new Date().toISOString(),
    };

    if (existing < 0) {
        snapshot.stops.push(stop);
    } else {
        snapshot.stops[existing] = stop;
    }
}

function classifyError(current: RunLifecycle): { kind: RunStopKind; reason: string; recoverable: boolean } {
    const reason = current.lastError?.message ?? 'The run ended with an error, but no precise reason was recorded.';

    return {
        kind: /Execution (?:paused|stalled):/u.test(reason) ? 'paused' : 'failed',
        reason,
        recoverable: current.lastError?.recoverable ?? true,
    };
}

function errorRetryability(error: unknown): boolean | undefined {
    const seen = new Set<object>();

    while (error && typeof error === 'object' && !seen.has(error)) {
        seen.add(error);

        if ('isRetryable' in error && typeof error.isRetryable === 'boolean') {
            return error.isRetryable;
        }

        error = 'cause' in error ? error.cause : undefined;
    }

    return undefined;
}

/** Application-owned lifecycle records in native thread metadata; model output is not required. */
export class RunStatusJournal {
    readonly #writes = new Map<string, Promise<unknown>>();
    readonly #sessions = new Map<string, Session>();
    readonly #pending = new Map<string, { session: Session; snapshot: RunStatusSnapshot }>();
    readonly #onError: (error: unknown) => void;

    public constructor(onError: (error: unknown) => void) {
        this.#onError = onError;
    }

    async #update<T>(
        session: Session,
        update: (snapshot: RunStatusSnapshot) => T | Promise<T>,
        retainFailedUpdate = true,
    ): Promise<T> {
        const threadId = session.thread.getId();

        if (!threadId) {
            throw new Error('Cannot record run status without a thread.');
        }

        const previous = this.#writes.get(threadId);
        const work = Promise.resolve(previous)
            .catch(() => undefined)
            .then(async () => {
                const requestContext = await session.machinery.buildRequestContext();
                const controller = requestContext.get<'controller', AgentControllerRequestContext | undefined>(
                    'controller',
                );

                if (
                    controller?.threadId !== threadId ||
                    controller.resourceId !== session.identity.getResourceId() ||
                    !controller.getThreadSetting ||
                    !controller.setThreadSetting
                ) {
                    throw new Error('Strict run status persistence is unavailable for this thread.');
                }

                // Request-scoped settings propagate errors and share the controller's metadata write queue.
                const pending = this.#pending.get(threadId);

                if (pending) {
                    await controller.setThreadSetting({ key: RUN_STATUS_KEY, value: pending.snapshot });
                    this.#pending.delete(threadId);
                }

                const stored = await controller.getThreadSetting(RUN_STATUS_KEY);
                const parsed = statusSchema.safeParse(stored);

                if (stored !== undefined && stored !== null && !parsed.success) {
                    throw new Error('Stored run status is invalid; refusing to overwrite it.');
                }

                const snapshot = parsed.success ? parsed.data : emptyStatus();
                const before = JSON.stringify(snapshot);
                const result = await update(snapshot);

                if (JSON.stringify(snapshot) !== before) {
                    if (retainFailedUpdate) {
                        this.#pending.set(threadId, { session, snapshot: structuredClone(snapshot) });
                    }

                    await controller.setThreadSetting({ key: RUN_STATUS_KEY, value: snapshot });
                    this.#pending.delete(threadId);
                }

                return result;
            });

        this.#writes.set(threadId, work);

        try {
            return await work;
        } finally {
            if (this.#writes.get(threadId) === work) {
                this.#writes.delete(threadId);
            }
        }
    }

    /** Return true only when this call durably reserves a new lifecycle. */
    public begin(session: Session, startEvent = false): Promise<boolean> {
        const threadId = session.thread.getId();
        const modeId = session.mode.get();

        if (threadId) {
            this.#sessions.set(threadId, session);
        }

        // A pre-dispatch marker is speculative: failure must leave the previous stop retryable.
        // agent_start instead confirms native execution and must retain its failed diagnostic write.
        return this.#update(
            session,
            (snapshot) => {
                if (!startEvent && snapshot.current && session.run.isRunning()) {
                    return false;
                }

                if (snapshot.current?.state === 'running' && snapshot.current.runtimeId === RUNTIME_ID) {
                    return false;
                }

                if (snapshot.current?.state === 'running') {
                    finish(
                        snapshot,
                        'interrupted',
                        'The runtime ended before recording a stop reason. Its precise cause is unavailable.',
                    );
                }

                snapshot.current = {
                    id: randomUUID(),
                    runtimeId: RUNTIME_ID,
                    startedAt: new Date().toISOString(),
                    modeId,
                    state: 'running',
                };

                return true;
            },
            startEvent,
        );
    }

    public offerHandoff(session: Session, modeId: string, offer: HandoffOffer, signal?: AbortSignal): Promise<boolean> {
        return this.#update(
            session,
            ({ current }) => {
                if (signal?.aborted || current?.state !== 'running' || current.modeId !== modeId || current.handoff) {
                    return false;
                }

                current.handoff = offer;

                return true;
            },
            false,
        );
    }

    public dismissHandoff(session: Session, runId: string): Promise<void> {
        return this.#update(
            session,
            ({ current }) => {
                if (current?.id === runId && current.state === 'complete') {
                    delete current.handoff;
                }
            },
            false,
        );
    }

    public async requestedStop(session: Session, kind: RunStopKind, reason: string): Promise<void> {
        await this.#update(session, (snapshot) => {
            if (snapshot.current?.state === 'running' || snapshot.current?.state === 'suspended') {
                snapshot.current.requestedStop = { kind, reason };
                finish(snapshot, kind, reason);
            }
        });
    }

    /** Record native events in order, including failures that occur before an assistant message exists. */
    public event(session: Session, event: AgentControllerEvent): void {
        if (event.type === 'agent_start') {
            void this.begin(session, true).catch(this.#onError);

            return;
        }

        if (event.type === 'goal_evaluation' && !event.payload.pending && event.payload.status === 'paused') {
            const reason =
                event.payload.pausedReason ??
                `The conversation goal paused after ${event.payload.iteration} evaluations (limit: ${event.payload.maxRuns}).`;

            void this.requestedStop(session, 'paused', reason).catch(this.#onError);

            return;
        }

        if (event.type !== 'agent_end' && event.type !== 'error') {
            return;
        }

        if (event.type === 'agent_end') {
            this.#sessions.delete(session.thread.getId() ?? '');
        }

        const running = session.run.isRunning();
        void this.#update(session, (snapshot) => {
            let current = snapshot.current;

            if (!current && event.type === 'error') {
                current = {
                    id: randomUUID(),
                    runtimeId: RUNTIME_ID,
                    startedAt: new Date().toISOString(),
                    state: 'running',
                };
                snapshot.current = current;
            }

            // Terminal causes are immutable until agent_start creates the next lifecycle.
            if (!current || current.state === 'stopped' || current.state === 'complete') {
                return;
            }

            if (event.type === 'error') {
                const retryable = event.retryable ?? errorRetryability(event.error);

                // A terminal provider error can precede teardown while the native run is still active.
                if (current.lastError?.recoverable !== false) {
                    current.lastError = {
                        message: event.error instanceof Error ? event.error.message : String(event.error),
                        recoverable: retryable !== false,
                    };
                }

                if (event.finishReason === 'tripwire' || retryable === false || (!running && retryable !== true)) {
                    const error = classifyError(current);
                    finish(snapshot, error.kind, error.reason, error.recoverable);
                }

                return;
            }

            if (event.abortReason === 'thread-lease-lost') {
                finish(snapshot, 'interrupted', 'The run was interrupted: thread-lease-lost.', false);
            } else if (current.requestedStop) {
                finish(snapshot, current.requestedStop.kind, current.requestedStop.reason);
            } else if (event.reason === 'complete') {
                current.state = 'complete';
                current.lastError = undefined;
                current.requestedStop = undefined;
            } else if (event.reason === 'suspended') {
                current.state = 'suspended';
            } else if (event.reason === 'error' || current.lastError) {
                const error = classifyError(current);
                finish(snapshot, error.kind, error.reason, error.recoverable);
            } else {
                const reason = event.abortReason
                    ? `The run was interrupted: ${event.abortReason}.`
                    : 'The run was aborted without a recorded cause. Its precise reason is unavailable.';

                finish(snapshot, 'interrupted', reason, event.abortReason !== 'thread-lease-lost');
            }
        }).catch(this.#onError);
    }

    public read(session: Session): Promise<RunStatusSnapshot> {
        return this.#update(session, async (snapshot) => {
            if (snapshot.current?.state === 'running' && snapshot.current.runtimeId !== RUNTIME_ID) {
                finish(
                    snapshot,
                    'interrupted',
                    'The runtime ended before recording a stop reason. Its precise cause is unavailable.',
                );
            }

            if (
                !snapshot.current &&
                !session.run.isRunning() &&
                !session.approval.isArmed() &&
                !session.suspensions.hasPending()
            ) {
                // Older sessions have no application marker; use native stored error metadata where available.
                const messages = await session.thread.listActiveMessages({ limit: 20 });
                const currentSnapshot: RunStatusSnapshot = snapshot;

                if (
                    currentSnapshot.current ||
                    session.run.isRunning() ||
                    session.approval.isArmed() ||
                    session.suspensions.hasPending()
                ) {
                    return structuredClone(snapshot);
                }

                const last = messages.at(-1);
                const metadata = last?.role === 'assistant' ? last.content.metadata : undefined;
                const reason = typeof metadata?.errorMessage === 'string' ? metadata.errorMessage : undefined;
                const stopReason = metadata?.stopReason;
                const lastPart = last?.content.parts.at(-1)?.type;
                const incomplete =
                    last?.role === 'assistant' && (lastPart === 'step-start' || lastPart === 'tool-invocation');

                if (
                    last &&
                    (reason ||
                        stopReason === 'error' ||
                        stopReason === 'aborted' ||
                        (incomplete && (!stopReason || stopReason === 'tool-calls' || stopReason === 'tool_use')))
                ) {
                    currentSnapshot.current = {
                        id: `legacy:${last.id}`,
                        runtimeId: RUNTIME_ID,
                        startedAt: new Date(last.createdAt).toISOString(),
                        state: 'running',
                    };

                    if (reason || stopReason === 'error') {
                        currentSnapshot.current.lastError = {
                            message: reason ?? 'The run ended with an error, but no precise reason was recorded.',
                            recoverable: true,
                        };
                        const error = classifyError(currentSnapshot.current);
                        finish(currentSnapshot, error.kind, error.reason, error.recoverable);
                    } else {
                        finish(
                            currentSnapshot,
                            'interrupted',
                            'The previous run has no recorded completion or precise stop reason. Review pending work before continuing.',
                        );
                    }
                }
            }

            return structuredClone(snapshot);
        });
    }

    public async interrupt(session: Session, reason: string): Promise<void> {
        await this.#update(session, (snapshot) => {
            if (snapshot.current?.state === 'running') {
                finish(snapshot, 'interrupted', reason);
                snapshot.current.requestedStop = { kind: 'interrupted', reason };
            }
        });
    }

    public async interruptResource(resourceId: string | undefined, reason: string): Promise<void> {
        for (const [threadId, session] of this.#sessions) {
            if (resourceId === undefined || session.identity.getResourceId() === resourceId) {
                try {
                    await this.interrupt(session, reason);
                } catch (error) {
                    this.#onError(error);
                } finally {
                    this.#sessions.delete(threadId);
                }
            }
        }
    }

    public async flush(): Promise<void> {
        await Promise.all([...this.#writes.values()]);
        await Promise.all([...this.#pending.values()].map(({ session }) => this.#update(session, () => undefined)));
    }
}
