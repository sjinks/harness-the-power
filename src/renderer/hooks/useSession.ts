import {
    type AgentControllerEvent,
    type KnownAgentControllerEvent,
    type MastraClient,
    type MastraDBMessage,
    isKnownAgentControllerEvent,
} from '@mastra/client-js';
import type { ChatImage } from '../../shared/file-context';
import {
    type ConversationGoal,
    type PermissionPolicyView,
    type PermissionPreset,
    type PermissionRulesView,
    type QueuedMessage,
    TOOL_EXECUTION_FINISHED,
} from '../../shared/protocol';
import type { ModelSelection } from '../../shared/model-router';
import type { ContextWindowUsage } from '../../shared/context-window';
import type { RunStatusSnapshot } from '../../shared/run-status';
import { goalMaxRunsFromNative } from '../../shared/execution-limits';
import { queuedMessageId } from '../../shared/queued-messages';
import { type Api, ApiError, type SessionRouting } from '../api/client';
import { errorMessage } from '../lib/format';
import { isUserMessage, pendingUserMessage, userMessageTextParts } from '../lib/messages';
import { Store } from '../state/store';
import { type CompactionFeedback, compactionFeedback } from '../../shared/context-feedback';

type SessionClient = ReturnType<ReturnType<MastraClient['getAgentController']>['session']>;

/** Tools that may change files in the workspace; the app reloads its file views once one of them has finished. */
const FILE_CHANGING_TOOLS = new Set([
    'write_file',
    'edit_file',
    'ast_edit',
    'delete_path',
    'mkdir',
    'apply_patch',
    'execute_command',
]);

/** The session's live UI snapshot as Mastra's controller maintains it (maps arrive as plain records). */
export type DisplayState = Extract<KnownAgentControllerEvent, { type: 'display_state_changed' }>['displayState'];

export interface SessionViewState {
    status: 'connecting' | 'live' | 'error';
    /** The transcript can render before the event stream is ready for interactive turns. */
    snapshotLoaded?: boolean;
    /** Connection problem, if any. */
    error?: string;
    /** Stored conversation, reloaded after each run. */
    messages: MastraDBMessage[];
    /** Messages of the run in flight, rebuilt from the stream; merged into `messages` once the run ends. */
    liveMessages: MastraDBMessage[];
    /** Follow-ups awaiting delivery or a retry, including local actions in progress. */
    queuedMessages: (QueuedMessage & { pending: boolean })[];
    running: boolean;
    submitting: boolean;
    /** Last failure the agent reported for this run. */
    runError?: string;
    runStatus?: RunStatusSnapshot | null;
    runStatusError?: string;
    continuing?: boolean;
    continuationError?: string;
    display: DisplayState | null;
    finishedToolCalls?: ReadonlySet<string>;
    tasks: DisplayState['tasks'];
    modeId?: string;
    modelId?: string;
    routing: SessionRouting;
    contextWindow: ContextWindowUsage | null;
    compaction?: CompactionFeedback;
    permissions: PermissionRulesView;
    goal?: ConversationGoal | null;
}

type MessageUpdate = Extract<KnownAgentControllerEvent, { type: 'message_update' }>['event'];

function isRunningInvocation(state: string): boolean {
    return (
        state === 'partial-call' || state === 'call' || state === 'approval-requested' || state === 'approval-responded'
    );
}

function settleToolCard(
    messages: MastraDBMessage[],
    event: Extract<KnownAgentControllerEvent, { type: 'tool_end' }>,
): MastraDBMessage[] | undefined {
    const matches = (part: MastraDBMessage['content']['parts'][number]) =>
        part.type === 'tool-invocation' && part.toolInvocation.toolCallId === event.toolCallId;
    const index = messages.findLastIndex((message) => message.content.parts.some(matches));

    if (index === -1) {
        return undefined;
    }

    const message = messages[index];
    const parts = message.content.parts.map((part) =>
        part.type === 'tool-invocation' && matches(part) && isRunningInvocation(part.toolInvocation.state)
            ? {
                  ...part,
                  toolInvocation: {
                      ...part.toolInvocation,
                      state: event.denied ? ('output-denied' as const) : ('result' as const),
                      result: event.result,
                      isError: event.isError,
                  },
              }
            : part,
    );

    if (parts.every((part, partIndex) => part === message.content.parts[partIndex])) {
        return messages;
    }

    return messages.with(index, { ...message, content: { ...message.content, parts } });
}

/** Applies a compact stream delta to its message, as described by the Agent Controller event contract. */
export function applyMessageUpdate(message: MastraDBMessage, update: MessageUpdate): MastraDBMessage {
    const parts = [...message.content.parts] as MastraDBMessage['content']['parts'];

    if (update.type === 'text-delta') {
        const index = parts.findLastIndex((part) => part.type === 'text');
        const part = index >= 0 ? parts[index] : undefined;

        if (part?.type === 'text') {
            parts[index] = { ...part, text: part.text + update.delta };
        } else {
            parts.push({ type: 'text', text: update.delta });
        }
    } else if (update.type === 'reasoning-delta') {
        const existing = update.index >= 0 && update.index < parts.length ? parts[update.index] : undefined;
        const reasoning = `${existing?.type === 'reasoning' ? existing.reasoning : ''}${update.delta}`;
        parts[update.index] = {
            type: 'reasoning',
            reasoning,
            details: [{ type: 'text', text: reasoning }],
        };
    } else {
        parts[update.index] = update.part;
    }

    return { ...message, content: { ...message.content, parts } };
}

interface Snapshot {
    runStatus: RunStatusSnapshot | null;
    runStatusError?: string;
    tasks: DisplayState['tasks'];
    modeId?: string;
    modelId?: string;
    routing: SessionRouting;
    messages: MastraDBMessage[];
    permissions: PermissionRulesView;
    goal: ConversationGoal | null;
}

/** Resume payload shapes for the tools the harness renders as interactive cards. */
export type SuspensionResume = string | string[] | { action: 'approved' | 'rejected'; feedback?: string };

const IDLE_VIEW: SessionViewState = {
    status: 'connecting',
    messages: [],
    liveMessages: [],
    queuedMessages: [],
    running: false,
    submitting: false,
    display: null,
    tasks: [],
    routing: { turns: [] },
    contextWindow: null,
    permissions: {},
};

function describeError(event: Extract<KnownAgentControllerEvent, { type: 'error' }>): string {
    const error = event.error as { message?: string; responseBody?: string } | undefined;

    try {
        const body: unknown = JSON.parse(error?.responseBody ?? '');
        const providerMessage = (body as { error?: { message?: unknown } } | null)?.error?.message;

        if (typeof providerMessage === 'string') {
            return providerMessage;
        }
    } catch {
        // The provider did not send a JSON error body; keep the message.
    }

    return error?.message ?? 'The agent run failed';
}

/**
 * One live connection to a Mastra controller session: loads the stored conversation, subscribes to its event
 * stream, and exposes the session operations the chat UI needs. Mastra owns the run; this class only relays.
 */
function messageAttachments(
    disabledTools?: readonly string[],
    images?: ChatImage[],
): [disabledTools?: readonly string[], images?: ChatImage[]] {
    if (images?.length) {
        return [disabledTools, images];
    }

    return disabledTools?.length ? [disabledTools] : [];
}

export class SessionConnection {
    public readonly view = new Store<SessionViewState>({ ...IDLE_VIEW });
    public readonly threadId: string;
    public readonly controllerId: string;
    public readonly workspacePath: string | undefined;
    public readonly api: Api;
    readonly #session: SessionClient;
    #subscription: { unsubscribe: () => void } | undefined;
    #openId: symbol | undefined;
    #reloading = false;
    #reloadAgain = false;
    #routingLoad = 0;
    #contextLoad = 0;
    #modeRevision = 0;
    #modelRevision = 0;
    #queueLoad = 0;
    #taskRevision = 0;
    #runStatusRevision = 0;
    #continuing = false;
    #contextTimer: ReturnType<typeof setTimeout> | undefined;
    #compactionTimer: ReturnType<typeof setTimeout> | undefined;
    #pendingMessageId = 0;
    /** Ids of the file-changing tool calls that started and have not finished. */
    readonly #fileChangingCalls = new Set<string>();

    public constructor(
        api: Api,
        options: {
            controllerId: string;
            threadId: string;
            workspacePath?: string;
            onChanged: () => void;
            onError: (message: string) => void;
            onFilesChanged?: () => void;
        },
    ) {
        this.api = api;
        this.controllerId = options.controllerId;
        this.threadId = options.threadId;
        this.workspacePath = options.workspacePath;
        this.#listener = options;
        this.#session = api.mastra.getAgentController(options.controllerId).session(options.threadId);
    }

    readonly #listener: {
        onChanged: () => void;
        onError: (message: string) => void;
        onFilesChanged?: () => void;
    };

    public async open(): Promise<void> {
        const id = Symbol();
        this.#openId = id;
        this.view.set({ status: 'connecting', error: undefined });
        const isOpen = (): boolean => this.#openId === id;

        try {
            await this.api.resumeSession(this.threadId, this.workspacePath);

            if (!isOpen()) {
                return;
            }

            const snapshot = await this.#snapshot();

            if (!isOpen()) {
                return;
            }

            this.view.set({ ...snapshot, display: null, snapshotLoaded: true });
            void this.refreshContextWindow();
            const subscription = await this.#session.subscribe({
                onEvent: (event) => {
                    if (isOpen()) {
                        this.#handleEvent(event);
                    }
                },
                onError: (error) => {
                    if (isOpen()) {
                        this.view.set({ status: 'error', error: errorMessage(error) });
                    }
                },
                onReconnect: () => {
                    if (isOpen()) {
                        this.view.set({ compaction: undefined });
                        void this.#reload();
                        void this.#refreshQueuedMessages();
                    }
                },
                reconnect: true,
                idleTimeoutMs: 90_000,
            });

            if (!isOpen()) {
                subscription.unsubscribe();

                return;
            }

            this.#subscription = subscription;

            if (this.view.state.status === 'connecting') {
                this.view.set({ status: 'live' });
            }

            // Recover changes made after the initial snapshot but before the stream was attached.
            await Promise.all([this.#reload('reconcile'), this.#refreshQueuedMessages()]);
        } catch (error) {
            if (isOpen()) {
                this.view.set({ status: 'error', error: errorMessage(error) });
            }
        }
    }

    public close(): void {
        this.#openId = undefined;
        clearTimeout(this.#contextTimer);
        this.#contextTimer = undefined;
        clearTimeout(this.#compactionTimer);
        this.#compactionTimer = undefined;
        this.#subscription?.unsubscribe();
        this.#subscription = undefined;
        this.view.set({ compaction: undefined, finishedToolCalls: undefined });
    }

    public async history(): Promise<MastraDBMessage[]> {
        const result = await this.#session.listMessages(this.threadId, {
            perPage: false,
            orderBy: { field: 'createdAt', direction: 'ASC' },
        });

        return result.messages;
    }

    async #snapshot(): Promise<Snapshot> {
        const stateRequest = this.#session.state();
        const historyRequest = this.history();
        const permissionsRequest: Promise<PermissionRulesView | null | undefined> = this.#session.getPermissions();
        const [state, history, permissions, goal, routing, runStatus] = await Promise.all([
            stateRequest,
            historyRequest,
            permissionsRequest,
            this.api.goal(this.threadId, this.workspacePath),
            this.api.sessionRouting(this.threadId, this.workspacePath),
            this.api.runStatus(this.threadId, this.workspacePath).then(
                (status) => ({ runStatus: status, runStatusError: undefined }),
                (error: unknown) => ({ runStatus: null, runStatusError: errorMessage(error) }),
            ),
        ]);

        return {
            ...runStatus,
            tasks: state.tasks ?? [],
            modeId: state.modeId,
            modelId: state.modelId,
            messages: history,
            permissions: permissions ?? {},
            goal,
            routing,
        };
    }

    public async refreshContextWindow(): Promise<void> {
        const id = this.#openId;
        const load = ++this.#contextLoad;
        const contextWindow = await this.api.contextWindow(this.threadId, this.workspacePath).catch(() => null);

        if (id !== undefined && this.#openId === id && load === this.#contextLoad) {
            this.view.set({ contextWindow });
        }
    }

    #scheduleContextRefresh(): void {
        if (this.#contextTimer !== undefined) {
            return;
        }

        this.#contextTimer = setTimeout(() => {
            this.#contextTimer = undefined;
            void this.refreshContextWindow();
        }, 500);
    }

    #compactionEvent(event: { type: string; cycleId: string; error?: string }): void {
        const feedback = compactionFeedback(this.view.state.compaction, event);
        this.view.set({ compaction: feedback });
        clearTimeout(this.#compactionTimer);

        if (feedback?.phase === 'complete') {
            this.#compactionTimer = setTimeout(() => {
                if (this.view.state.compaction === feedback) {
                    this.view.set({ compaction: undefined });
                }
            }, 10_000);
        }

        this.#scheduleContextRefresh();
    }

    public async refreshRouting(): Promise<void> {
        const id = this.#openId;
        const load = ++this.#routingLoad;
        const routing = await this.api.sessionRouting(this.threadId, this.workspacePath);

        if (id !== undefined && this.#openId === id && load === this.#routingLoad) {
            this.view.set({ routing });
        }
    }

    async #refreshQueuedMessages(): Promise<void> {
        const opened = this.#openId;

        if (opened === undefined) {
            return;
        }

        const load = ++this.#queueLoad;

        try {
            const messages = await this.api.queuedMessages(this.threadId, this.workspacePath);

            if (this.#openId !== opened || this.#queueLoad !== load) {
                return;
            }

            this.view.set((current) => {
                const delivered = new Set([...current.messages, ...current.liveMessages].map(({ id }) => id));
                const pending = new Map(
                    current.queuedMessages.filter((item) => item.pending).map((item) => [item.id, item]),
                );
                const queuedMessages = messages.map((item) => {
                    const busy = pending.delete(item.id);

                    return { ...item, pending: busy };
                });

                return {
                    queuedMessages: [...queuedMessages, ...pending.values()].filter(({ id }) => !delivered.has(id)),
                };
            });
        } catch {
            // Keep the visible queue when a refresh fails. The next queue event or reconnect will retry.
        }
    }

    async #reload(reason: 'refresh' | 'reconcile' = 'refresh'): Promise<void> {
        const id = this.#openId;

        if (id === undefined) {
            return;
        }

        if (this.#reloading) {
            this.#reloadAgain = true;

            return;
        }

        this.#reloading = true;
        const routingLoad = this.#routingLoad;

        if (reason === 'refresh') {
            void this.refreshContextWindow();
        }

        const taskRevision = this.#taskRevision;
        const runStatusRevision = this.#runStatusRevision;
        const modeRevision = this.#modeRevision;
        const modelRevision = this.#modelRevision;
        const goal = this.view.state.goal;
        const finished = new Set(
            this.view.state.running
                ? []
                : this.view.state.liveMessages
                      .filter((message) => !message.id.startsWith('pending-'))
                      .map(({ id }) => id),
        );

        try {
            const snapshot = await this.#snapshot();

            if (this.#openId === id) {
                const latest = this.view.state;
                const modelId = modelRevision === this.#modelRevision ? snapshot.modelId : latest.modelId;
                const refreshedGoal =
                    snapshot.goal?.status === 'active' &&
                    snapshot.goal.objective === latest.goal?.objective &&
                    snapshot.goal.runsUsed === latest.goal.runsUsed &&
                    latest.goal.waitingForUser
                        ? { ...snapshot.goal, waitingForUser: true }
                        : snapshot.goal;
                const needsContextRefresh =
                    reason === 'reconcile' &&
                    (modelId !== latest.modelId ||
                        snapshot.messages.length !== latest.messages.length ||
                        snapshot.messages.at(-1)?.id !== latest.messages.at(-1)?.id);
                const storedIds = new Set(snapshot.messages.map((message) => message.id));
                // A steer or queued follow-up may already be streaming while history catches up.
                this.view.set((current) => ({
                    ...snapshot,
                    modeId: modeRevision === this.#modeRevision ? snapshot.modeId : current.modeId,
                    modelId,
                    tasks: taskRevision === this.#taskRevision ? snapshot.tasks : current.tasks,
                    runStatus: runStatusRevision === this.#runStatusRevision ? snapshot.runStatus : current.runStatus,
                    routing: routingLoad === this.#routingLoad ? snapshot.routing : current.routing,
                    goal: current.goal !== goal ? current.goal : refreshedGoal,
                    liveMessages: current.liveMessages.filter((message) => !finished.has(message.id)),
                    queuedMessages: current.queuedMessages.filter((message) => !storedIds.has(message.id)),
                    status: 'live',
                    error: undefined,
                }));

                if (needsContextRefresh && this.#openId === id) {
                    void this.refreshContextWindow();
                }
            }
        } catch (error) {
            if (this.#openId === id) {
                if (reason === 'reconcile') {
                    // Keep the initial snapshot and let stream callbacks own connection errors.
                    console.warn('Session opening reconciliation failed', errorMessage(error));
                } else {
                    this.view.set({ status: 'error', error: errorMessage(error) });
                }
            }
        } finally {
            this.#reloading = false;

            if (this.#reloadAgain) {
                this.#reloadAgain = false;
                void this.#reload();
            }
        }
    }

    #handleEvent(event: AgentControllerEvent): void {
        if (!isKnownAgentControllerEvent(event)) {
            return;
        }

        switch (event.type) {
            case 'goal_evaluation': {
                const { objective, status, iteration, maxRuns, pausedReason, waitingForUser, pending } = event.payload;

                if (!pending) {
                    this.view.set({
                        goal: {
                            objective,
                            status,
                            runsUsed: iteration,
                            maxRuns: goalMaxRunsFromNative(maxRuns),
                            pausedReason,
                            waitingForUser,
                        },
                    });
                }

                break;
            }
            case 'task_updated':
                this.#taskRevision++;
                this.view.set({ tasks: event.tasks });
                break;
            case 'display_state_changed': {
                // The display's task mirror may be unhydrated or stale. Only task_updated and
                // persisted session state are authoritative for the task panel.
                // Opening or reconnecting mid-run can miss agent_start, but the snapshot includes its state.
                const progress = event.displayState.omProgress;
                this.view.set((current) => ({
                    display: event.displayState,
                    running: event.displayState.isRunning,
                    // Seed late subscribers once. Later snapshots can retain partial results for reused call IDs.
                    finishedToolCalls:
                        current.display === null && current.finishedToolCalls === undefined
                            ? new Set(
                                  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Older display frames may omit the map.
                                  Object.entries(event.displayState.activeTools ?? {})
                                      .filter(([, tool]) => tool.partialResult === TOOL_EXECUTION_FINISHED)
                                      .map(([id]) => id),
                              )
                            : current.finishedToolCalls,
                    compaction:
                        current.compaction ??
                        (progress.status !== 'idle'
                            ? { phase: progress.status, cycleId: progress.cycleId ?? 'restored' }
                            : undefined),
                }));
                break;
            }
            case 'om_observation_start':
            case 'om_observation_end':
            case 'om_observation_failed':
            case 'om_reflection_start':
            case 'om_reflection_end':
            case 'om_reflection_failed':
            case 'om_activation':
                this.#compactionEvent(event);
                break;
            case 'om_status':
                this.#scheduleContextRefresh();
                break;
            case 'agent_start':
                this.#runStatusRevision++;
                this.view.set((current) => ({
                    running: true,
                    finishedToolCalls: undefined,
                    runError: undefined,
                    continuationError: undefined,
                    runStatus: current.runStatus?.current
                        ? { ...current.runStatus, current: { ...current.runStatus.current, state: 'running' } }
                        : current.runStatus,
                    goal: current.goal?.waitingForUser ? { ...current.goal, waitingForUser: false } : current.goal,
                }));
                void this.refreshRouting().catch(() => undefined);
                break;
            case 'message_start': {
                const incoming = structuredClone<MastraDBMessage>(event.message);
                this.view.set((current) => {
                    const liveMessages = current.liveMessages;
                    const existing = liveMessages.find((message) => message.id === incoming.id);
                    const queued = current.queuedMessages.some((message) => message.id === incoming.id);
                    // Replace the optimistic copy in place when the stream echoes the corresponding question.
                    const text = isUserMessage(incoming) ? userMessageTextParts(incoming).join('\n') : '';
                    const pending =
                        text && !queued
                            ? liveMessages.find(
                                  (message) =>
                                      message.id.startsWith('pending-') &&
                                      userMessageTextParts(message).join('\n') === text,
                              )
                            : undefined;
                    const replace = existing ?? pending;

                    return {
                        liveMessages: replace
                            ? liveMessages.map((message) => (message.id === replace.id ? incoming : message))
                            : [...liveMessages, incoming],
                        queuedMessages: queued
                            ? current.queuedMessages.filter((message) => message.id !== incoming.id)
                            : current.queuedMessages,
                    };
                });

                if (incoming.role === 'assistant') {
                    void this.refreshRouting().catch(() => undefined);
                }

                break;
            }
            case 'message_update':
                this.view.set((current) => ({
                    liveMessages: current.liveMessages.map((message) =>
                        message.id === event.id ? applyMessageUpdate(message, event.event) : message,
                    ),
                }));
                break;
            case 'follow_up_queued':
                void this.#refreshQueuedMessages();
                break;
            case 'agent_end':
                this.#runStatusRevision++;
                this.view.set((current) => ({
                    running: false,
                    finishedToolCalls: event.reason === 'suspended' ? current.finishedToolCalls : undefined,
                }));
                void this.#reload();
                void this.#refreshQueuedMessages();
                this.#listener.onChanged();
                break;
            case 'tool_start':
                this.#clearToolExecutionFeedback(event.toolCallId);

                if (FILE_CHANGING_TOOLS.has(event.toolName)) {
                    this.#fileChangingCalls.add(event.toolCallId);
                }

                break;
            case 'tool_update':
                if (
                    event.partialResult === TOOL_EXECUTION_FINISHED &&
                    !this.view.state.finishedToolCalls?.has(event.toolCallId)
                ) {
                    this.view.set({
                        finishedToolCalls: new Set(this.view.state.finishedToolCalls).add(event.toolCallId),
                    });
                }

                break;
            case 'tool_end': {
                this.#clearToolExecutionFeedback(event.toolCallId);
                // A resumed or reconnected stream may deliver the outcome without the corresponding part update.
                const current = this.view.state;
                const liveMessages = settleToolCard(current.liveMessages, event);

                if (liveMessages && liveMessages !== current.liveMessages) {
                    this.view.set({ liveMessages });
                } else if (!liveMessages) {
                    const messages = settleToolCard(current.messages, event);

                    if (messages && messages !== current.messages) {
                        this.view.set({ messages });
                    }
                }

                if (this.#fileChangingCalls.delete(event.toolCallId)) {
                    this.#listener.onFilesChanged?.();
                }

                break;
            }
            case 'thread_title_updated':
            case 'tool_approval_required':
            case 'tool_suspended':
            case 'tool_suspension_cancelled':
                this.#listener.onChanged();
                break;
            case 'mode_changed':
                this.#modeRevision++;
                this.view.set({ modeId: event.modeId });
                this.#listener.onChanged();
                break;
            case 'model_changed':
                this.#applyModel(event.modelId);
                void this.refreshRouting().catch(() => undefined);
                void this.refreshContextWindow();
                this.#listener.onChanged();
                break;
            case 'error':
                if (event.retryable === true) {
                    break;
                }

                this.#runStatusRevision++;
                this.view.set({ runError: describeError(event) });
                // The journal may already be terminal while native teardown is still running.
                void this.#reload();
                this.#listener.onError(describeError(event));
                break;
            default:
                break;
        }
    }

    #clearToolExecutionFeedback(toolCallId: string): void {
        const finished = this.view.state.finishedToolCalls;

        if (finished?.has(toolCallId)) {
            const remaining = new Set(finished);
            remaining.delete(toolCallId);
            this.view.set({ finishedToolCalls: remaining });
        }
    }

    public async decideHandoff(runId: string, choice: number | null): Promise<void> {
        this.view.set({ submitting: true });

        try {
            await this.api.decideHandoff(this.threadId, this.workspacePath, runId, choice);
            this.view.set((current) => {
                const status = current.runStatus;

                if (status?.current?.id !== runId) {
                    return {};
                }

                return { runStatus: { ...status, current: { ...status.current, handoff: undefined } } };
            });
        } finally {
            this.view.set({ submitting: false });
        }
    }

    public async send(
        content: string,
        optimistic?: MastraDBMessage,
        steer?: boolean,
        queuedMessageId?: string,
        disabledTools?: readonly string[],
        images?: ChatImage[],
    ): Promise<void> {
        const pending = optimistic ?? pendingUserMessage(`pending-${++this.#pendingMessageId}`, content, images);
        // Show the message at once; the stored copy replaces it when the stream echoes it.
        this.view.set((current) => ({ liveMessages: [...current.liveMessages, pending], submitting: true }));

        try {
            await this.api.sendMessage(
                this.threadId,
                this.workspacePath,
                content,
                steer,
                undefined,
                queuedMessageId,
                ...messageAttachments(disabledTools, images),
            );
        } catch (error) {
            this.view.set((current) => ({
                liveMessages: current.liveMessages.filter((message) => message.id !== pending.id),
            }));

            throw error;
        } finally {
            this.view.set({ submitting: false });
        }
    }

    /** Queues a message for after the current turn; sent immediately when the session is idle. */
    public async followUp(content: string, disabledTools?: readonly string[], images?: ChatImage[]): Promise<void> {
        const id = queuedMessageId();
        this.view.set((current) => ({
            queuedMessages: [...current.queuedMessages, { id, text: content, pending: true }],
        }));

        try {
            await this.api.sendMessage(
                this.threadId,
                this.workspacePath,
                content,
                undefined,
                true,
                id,
                ...messageAttachments(disabledTools, images),
            );
            this.#setQueuedMessagePending(id, false);
        } catch (error) {
            this.#removeQueuedMessage(id);

            throw error;
        } finally {
            void this.#refreshQueuedMessages();
        }
    }

    #setQueuedMessagePending(id: string, pending: boolean): void {
        ++this.#queueLoad;
        this.view.set((current) => ({
            queuedMessages: current.queuedMessages.map((message) =>
                message.id === id ? { ...message, pending } : message,
            ),
        }));
    }

    #removeQueuedMessage(id: string): void {
        ++this.#queueLoad;
        this.view.set((current) => ({
            queuedMessages: current.queuedMessages.filter((message) => message.id !== id),
        }));
    }

    public async actOnQueuedMessage(id: string, action: 'cancel' | 'steer'): Promise<void> {
        const message = this.view.state.queuedMessages.find((item) => item.id === id);

        if (!message || message.pending) {
            return;
        }

        this.#setQueuedMessagePending(id, true);

        try {
            if (action === 'steer') {
                await this.send(message.text, undefined, true, id);
            } else {
                await this.api.cancelQueuedMessage(this.threadId, this.workspacePath, id);
            }

            this.#removeQueuedMessage(id);
        } catch (error) {
            if (error instanceof ApiError && error.status === 410) {
                this.#removeQueuedMessage(id);
            } else {
                this.#setQueuedMessagePending(id, false);
            }

            throw error;
        } finally {
            void this.#refreshQueuedMessages();
        }
    }

    /** Aborts the running turn and sends `content` as the next one. */
    public steer(content: string, disabledTools?: readonly string[], images?: ChatImage[]): Promise<void> {
        return this.send(content, undefined, true, undefined, disabledTools, images);
    }

    /** Explicitly resumes a recorded stop without touching the composer's unsent draft. */
    public async continueRun(stopId: string): Promise<void> {
        if (
            this.#continuing ||
            this.view.state.running ||
            this.view.state.submitting ||
            this.view.state.status !== 'live'
        ) {
            return;
        }

        this.#continuing = true;
        this.view.set({ continuing: true, continuationError: undefined });

        try {
            await this.api.continueSession(this.threadId, stopId, this.workspacePath);
            this.#runStatusRevision++;
            this.view.set((current) => ({
                runError: undefined,
                runStatus: current.runStatus?.current
                    ? { ...current.runStatus, current: { ...current.runStatus.current, state: 'running' } }
                    : current.runStatus,
            }));
            await this.#reload();
        } catch (error) {
            this.view.set({ continuationError: errorMessage(error) });

            throw error;
        } finally {
            this.#continuing = false;
            this.view.set({ continuing: false });
        }
    }

    public abort(): Promise<void> {
        return this.api.abortSession(this.threadId, this.workspacePath);
    }

    public async approve(toolCallId: string, options: { alwaysAllowCategory?: boolean } = {}): Promise<void> {
        await this.#session.approveTool(toolCallId, true, options);
    }

    public async reject(toolCallId: string): Promise<void> {
        await this.#session.approveTool(toolCallId, false);
    }

    public async respond(toolCallId: string, resumeData: SuspensionResume): Promise<'sent' | 'unavailable'> {
        const ack = await this.#session.respondToToolSuspension(toolCallId, resumeData);

        if (!ack.ok) {
            if (ack.reason === 'no_pending_suspension' || ack.reason === 'not_pending') {
                void this.#refreshSuspensionHistory(toolCallId);

                return 'unavailable';
            }

            const detail = ack.reason ? ` (${ack.reason})` : '';

            throw new Error(`The server could not accept the response${detail}.`);
        }

        void this.#refreshSuspensionHistory(toolCallId);

        return 'sent';
    }

    async #refreshSuspensionHistory(toolCallId: string): Promise<void> {
        const opened = this.#openId;
        const previousMessages = this.view.state.messages;
        const history = await this.history().catch(() => undefined);

        if (!history || this.#openId !== opened || this.view.state.messages !== previousMessages) {
            return;
        }

        this.view.set((current) => {
            const settled = history.flatMap((message) =>
                message.content.parts.flatMap((part) =>
                    part.type === 'tool-invocation' &&
                    part.toolInvocation.toolCallId === toolCallId &&
                    !isRunningInvocation(part.toolInvocation.state)
                        ? [part.toolInvocation]
                        : [],
                ),
            );

            if (settled.length === 0) {
                return {};
            }

            const completed = new Map(settled.map((invocation) => [invocation.toolCallId, invocation]));
            const liveMessages = current.liveMessages.map((message) => {
                const parts = message.content.parts.map((part) => {
                    if (part.type !== 'tool-invocation') {
                        return part;
                    }

                    const invocation = completed.get(part.toolInvocation.toolCallId);

                    if (!invocation) {
                        return part;
                    }

                    return { ...part, toolInvocation: invocation };
                });
                const changed = parts.some((part, index) => part !== message.content.parts[index]);

                return changed ? { ...message, content: { ...message.content, parts } } : message;
            });

            return { messages: history, liveMessages };
        });
    }

    /** Switches the agent, adopting its named model only when the user did not explicitly select a model or router. */
    public async switchMode(modeId: string, modelId?: string): Promise<void> {
        const id = this.#openId;
        const revision = this.#modeRevision;
        await this.#session.switchMode(modeId);

        if (id !== undefined && this.#openId === id) {
            if (revision === this.#modeRevision) {
                this.#modeRevision++;
                this.view.set({ modeId });
            }

            this.#listener.onChanged();
        }

        if (modelId && !this.view.state.routing.selection) {
            await this.setSelection({ kind: 'model', modelId }, true);
        }
    }

    public async setSelection(selection: ModelSelection, implicit?: boolean): Promise<void> {
        const id = this.#openId;
        await this.api.setSelection(this.threadId, selection, this.workspacePath, implicit);

        if (id === undefined || this.#openId !== id) {
            return;
        }

        await Promise.all([this.#refreshSelectedModel(id), this.refreshRouting().catch(() => undefined)]);

        if (this.#openId === id) {
            this.#listener.onChanged();
        }
    }

    async #refreshSelectedModel(id: symbol): Promise<void> {
        // Read the effective model after an acknowledged save, even when its stream event was missed.
        // A model event received during this read takes precedence over the snapshot.
        const revision = this.#modelRevision;
        const state = await this.#session.state().catch(() => undefined);

        if (state && this.#openId === id && revision === this.#modelRevision) {
            const changed = state.modelId !== this.view.state.modelId;
            this.#applyModel(state.modelId);

            if (changed) {
                void this.refreshContextWindow();
            }
        }
    }

    #applyModel(modelId: string): void {
        this.#modelRevision++;
        this.view.set({ modelId });
    }

    public async setPermissionPreset(preset: PermissionPreset): Promise<boolean> {
        const result = await this.api.setPermissionPreset(this.threadId, this.workspacePath, preset);
        this.view.set({ permissions: result.rules });

        return result.externalHostFilesApproved;
    }

    public async refreshPermissions(): Promise<void> {
        this.view.set({ permissions: await this.#session.getPermissions() });
    }

    public async setPermissionPolicy(
        scope: { category: string } | { tool: string },
        policy: PermissionPolicyView,
    ): Promise<void> {
        if ('category' in scope) {
            await this.#session.setPermissionForCategory(
                scope.category as Parameters<SessionClient['setPermissionForCategory']>[0],
                policy,
            );
        } else {
            await this.#session.setPermissionForTool(scope.tool, policy);
        }

        this.view.set({ permissions: await this.#session.getPermissions() });
    }
}
