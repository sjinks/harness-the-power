import { useEffect, useState } from 'react';
import {
    isKnownAgentControllerEvent,
    type AgentControllerEvent,
    type KnownAgentControllerEvent,
    type MastraClient,
    type MastraDBMessage,
} from '@mastra/client-js';
import type { PermissionPolicyView, PermissionRulesView } from '../../shared/protocol';
import type { Api } from '../api/client';
import { errorMessage } from '../lib/format';
import { Store, useStore } from '../state/store';

type SessionClient = ReturnType<ReturnType<MastraClient['getAgentController']>['session']>;

/** The session's live UI snapshot as Mastra's controller maintains it (maps arrive as plain records). */
export type DisplayState = Extract<KnownAgentControllerEvent, { type: 'display_state_changed' }>['displayState'];

export interface SessionViewState {
    status: 'connecting' | 'live' | 'error';
    /** Connection problem, if any. */
    error?: string;
    /** Stored conversation, reloaded after each run. */
    messages: MastraDBMessage[];
    /** Messages of the run in flight, rebuilt from the stream; merged into `messages` once the run ends. */
    liveMessages: MastraDBMessage[];
    running: boolean;
    /** Last failure the agent reported for this run. */
    runError?: string;
    display: DisplayState | null;
    modeId?: string;
    modelId?: string;
    permissions: PermissionRulesView;
}

type MessageUpdate = Extract<KnownAgentControllerEvent, { type: 'message_update' }>['event'];

/** Applies a compact stream delta to its message, as described by the Agent Controller event contract. */
export function applyMessageUpdate(message: MastraDBMessage, update: MessageUpdate): MastraDBMessage {
    const parts = [...message.content.parts] as MastraDBMessage['content']['parts'];
    if (update.type === 'text-delta') {
        const index = parts.findLastIndex((part) => part.type === 'text');
        const part = parts[index];
        if (part && part.type === 'text') {
            parts[index] = { ...part, text: part.text + update.delta };
        } else {
            parts.push({ type: 'text', text: update.delta });
        }
    } else if (update.type === 'reasoning-delta') {
        const existing = parts[update.index];
        const reasoning = `${existing && existing.type === 'reasoning' ? existing.reasoning : ''}${update.delta}`;
        parts[update.index] = { type: 'reasoning', reasoning, details: [{ type: 'text', text: reasoning }] } as MastraDBMessage['content']['parts'][number];
    } else {
        parts[update.index] = update.part as MastraDBMessage['content']['parts'][number];
    }
    return { ...message, content: { ...message.content, parts } };
}

function isUserMessage(message: MastraDBMessage): boolean {
    return message.role === 'user' || (message.role === 'signal' && (message.content as { metadata?: { signal?: { type?: string } } }).metadata?.signal?.type === 'user');
}

interface Snapshot {
    modeId?: string;
    modelId?: string;
    messages: MastraDBMessage[];
    permissions: PermissionRulesView;
}

/** Resume payload shapes for the tools the harness renders as interactive cards. */
export type SuspensionResume = string | string[] | { action: 'approved' | 'rejected'; feedback?: string };

const IDLE_VIEW: SessionViewState = { status: 'connecting', messages: [], liveMessages: [], running: false, display: null, permissions: {} };
const idleStore = new Store<SessionViewState>(IDLE_VIEW);
const MESSAGES_PER_PAGE = 100;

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
export class SessionConnection {
    readonly view = new Store<SessionViewState>({ ...IDLE_VIEW });
    readonly threadId: string;
    readonly controllerId: string;
    readonly workspacePath: string | undefined;
    readonly api: Api;
    #session: SessionClient;
    #subscription: { unsubscribe: () => void } | undefined;
    #closed = false;
    #reloading = false;

    constructor(
        api: Api,
        options: { controllerId: string; threadId: string; workspacePath?: string; onChanged: () => void; onError: (message: string) => void },
    ) {
        this.api = api;
        this.controllerId = options.controllerId;
        this.threadId = options.threadId;
        this.workspacePath = options.workspacePath;
        this.#listener = options;
        this.#session = api.mastra.getAgentController(options.controllerId).session(options.threadId);
    }

    readonly #listener: { onChanged: () => void; onError: (message: string) => void; onQueued?: (content: string) => void };

    async open(): Promise<void> {
        // Get-or-create on the server: after a runtime restart this recovers the session from its stored thread.
        await this.#session.create();
        this.view.set(await this.#snapshot());
        this.#subscription = await this.#session.subscribe({
            onEvent: (event) => this.#handleEvent(event),
            onError: (error) => this.view.set({ status: 'error', error: errorMessage(error) }),
            onReconnect: () => void this.#reload(),
            reconnect: true,
            idleTimeoutMs: 90_000,
        });
        if (!this.#closed) {
            this.view.set({ status: 'live' });
        }
    }

    close(): void {
        this.#closed = true;
        this.#subscription?.unsubscribe();
    }

    async #snapshot(): Promise<Snapshot> {
        const [state, page, permissions] = await Promise.all([
            this.#session.state(),
            this.#session.listMessages(this.threadId, {
                page: 0,
                perPage: MESSAGES_PER_PAGE,
                orderBy: { field: 'createdAt', direction: 'ASC' },
            }),
            this.#session.getPermissions(),
        ]);
        return {
            modeId: state.modeId,
            modelId: state.modelId,
            messages: page.messages,
            permissions: (permissions ?? {}) as PermissionRulesView,
        };
    }

    async #reload(): Promise<void> {
        if (this.#reloading || this.#closed) {
            return;
        }
        this.#reloading = true;
        try {
            const snapshot = await this.#snapshot();
            if (!this.#closed) {
                this.view.set({ ...snapshot, liveMessages: [], status: 'live', error: undefined });
            }
        } catch (error) {
            if (!this.#closed) {
                this.view.set({ status: 'error', error: errorMessage(error) });
            }
        } finally {
            this.#reloading = false;
        }
    }

    #handleEvent(event: AgentControllerEvent): void {
        if (!isKnownAgentControllerEvent(event)) {
            return;
        }
        switch (event.type) {
            case 'display_state_changed':
                this.view.set({ display: event.displayState });
                break;
            case 'agent_start':
                this.view.set({ running: true, runError: undefined });
                break;
            case 'message_start': {
                const incoming = structuredClone(event.message) as MastraDBMessage;
                this.view.set((current) => {
                    // The optimistic bubble added on send stands in for the stored copy of the same user message.
                    const liveMessages = isUserMessage(incoming) ? current.liveMessages.filter((message) => !message.id.startsWith('pending-')) : current.liveMessages;
                    return { liveMessages: liveMessages.some((message) => message.id === incoming.id) ? liveMessages.map((message) => (message.id === incoming.id ? incoming : message)) : [...liveMessages, incoming] };
                });
                break;
            }
            case 'message_update':
                this.view.set((current) => ({ liveMessages: current.liveMessages.map((message) => (message.id === event.id ? applyMessageUpdate(message, event.event) : message)) }));
                break;
            case 'agent_end':
                this.view.set({ running: false });
                void this.#reload();
                this.#listener.onChanged();
                break;
            case 'thread_title_updated':
            case 'mode_changed':
            case 'tool_approval_required':
            case 'tool_suspended':
            case 'tool_suspension_cancelled':
                this.#listener.onChanged();
                break;
            case 'error':
                this.view.set({ runError: describeError(event) });
                this.#listener.onError(describeError(event));
                break;
            default:
                break;
        }
    }

    async send(content: string): Promise<void> {
        // Show the message at once; the stored copy replaces it when the stream echoes it.
        const optimistic: MastraDBMessage = {
            id: `pending-${Date.now()}`,
            role: 'user',
            createdAt: new Date(),
            content: { format: 2, parts: [{ type: 'text', text: content } as MastraDBMessage['content']['parts'][number]] },
        };
        this.view.set((current) => ({ liveMessages: [...current.liveMessages, optimistic] }));
        try {
            await this.api.sendMessage(this.threadId, this.workspacePath, content);
        } catch (error) {
            this.view.set((current) => ({ liveMessages: current.liveMessages.filter((message) => message.id !== optimistic.id) }));
            throw error;
        }
    }

    /** Queues a message for after the current turn; sent immediately when the session is idle. */
    async followUp(content: string): Promise<void> {
        this.#listener.onQueued?.(content);
        await this.#session.followUp(content);
    }

    /** Aborts the running turn and sends `content` as the next one. */
    steer(content: string): Promise<void> {
        return this.#session.steer(content);
    }

    abort(): Promise<void> {
        return this.#session.abort();
    }

    async approve(toolCallId: string, options: { alwaysAllowCategory?: boolean } = {}): Promise<void> {
        await this.#session.approveTool(toolCallId, true, options);
    }

    async reject(toolCallId: string): Promise<void> {
        await this.#session.approveTool(toolCallId, false);
    }

    async respond(toolCallId: string, resumeData: SuspensionResume): Promise<void> {
        await this.#session.respondToToolSuspension(toolCallId, resumeData);
    }

    /** Switches the agent. Mastra keeps the session's model across agents, so a model the agent names is switched to here. */
    async switchMode(modeId: string, modelId?: string): Promise<void> {
        await this.#session.switchMode(modeId);
        this.#listener.onChanged();
        if (modelId) {
            await this.switchModel(modelId);
        }
    }

    async switchModel(modelId: string): Promise<void> {
        await this.#session.switchModel(modelId);
        this.#listener.onChanged();
    }

    async setPermissionPolicy(scope: { category: string } | { tool: string }, policy: PermissionPolicyView): Promise<void> {
        if ('category' in scope) {
            await this.#session.setPermissionForCategory(scope.category as Parameters<SessionClient['setPermissionForCategory']>[0], policy);
        } else {
            await this.#session.setPermissionForTool(scope.tool, policy);
        }
        this.view.set({ permissions: (await this.#session.getPermissions()) as PermissionRulesView });
    }
}

/** The slice of the app controller the session hook depends on. */
export interface SessionHost {
    api: Api;
    sessions: Array<{ id: string; workspacePath?: string }>;
    /** Maps a workspace path (or `undefined` for quick chats) to its Mastra controller key. */
    controllerFor: (workspacePath: string | undefined) => string;
    onChanged: () => void;
    onError: (message: string) => void;
}

/**
 * Connects to a session for as long as it stays the active one. Returns the live view and the connection to act with.
 */
export function useSession(host: SessionHost, sessionId: string | undefined): { view: SessionViewState; connection: SessionConnection | null } {
    const [connection, setConnection] = useState<SessionConnection | null>(null);
    const api = host.api;
    const session = sessionId ? host.sessions.find((candidate) => candidate.id === sessionId) : undefined;
    const controllerId = session ? host.controllerFor(session.workspacePath) : undefined;

    useEffect(() => {
        if (!session || !controllerId) {
            setConnection(null);
            return;
        }
        const created = new SessionConnection(api, {
            controllerId,
            threadId: session.id,
            workspacePath: session.workspacePath,
            onChanged: host.onChanged,
            onError: host.onError,
        });
        setConnection(created);
        created.open().catch((error: unknown) => created.view.set({ status: 'error', error: errorMessage(error) }));
        return (): void => {
            created.close();
            setConnection((current) => (current === created ? null : current));
        };
        // The host callbacks are stable app-level functions; reconnect only when the session or its controller changes.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [api, session?.id, controllerId, session?.workspacePath]);

    return { view: useStore(connection?.view ?? idleStore), connection };
}
