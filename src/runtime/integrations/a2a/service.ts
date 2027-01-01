import { randomBytes, randomUUID } from 'node:crypto';
import type { Session } from '@mastra/core/agent-controller';
import { z } from 'zod';
import type { Logger } from '../../log.js';
import { RouteError } from '../../util.js';
import type { OpenWorkspace } from '../../workspaces.js';
import type { IntegrationWorkspaceSessions } from '../workspace-sessions.js';
import {
    A2A_LIMITS,
    A2aLedger,
    type A2aMetadata,
    type A2aPublication,
    type A2aTask,
    type A2aTaskState,
    agentIdSchema,
    terminal,
} from './ledger.js';
import { ANONYMOUS_ID, authorizeCaller, digest } from './authorization.js';
import { configurationSchema, issueSchema, publishSchema } from './management-schema.js';
import { type Watcher, handleWatcherEvent } from './task-watcher.js';
import {
    RpcError,
    agentCard,
    envelopeSchema,
    json,
    protocolRoute,
    readBody,
    rpcFailure,
    sendSchema,
    taskParamsSchema,
    taskView,
} from './protocol.js';

/**
 * Opt-in, non-streaming A2A 0.3 facade over HtP sessions.
 * The host MUST use a dedicated listener bound to 127.0.0.1, never the native Mastra A2A routes.
 * Management methods are local-only: the host authenticates them with its runtime token.
 * One service instance owns a profile database; close it before reopening that profile.
 */
export class A2aService {
    readonly #workspaces: IntegrationWorkspaceSessions;
    readonly #ledger: A2aLedger;
    readonly #log?: Pick<Logger, 'error'>;
    #metadata: A2aMetadata;
    #operation: Promise<unknown> = Promise.resolve();
    #protocolOperation: Promise<unknown> = Promise.resolve();
    readonly #writes = new Map<string, Promise<void>>();
    readonly #watchers = new Map<string, Watcher>();
    #pending = 0;
    #closed = false;
    #storageFailed = false;
    readonly #pendingRedactions = new Set<string>();
    #redactionGeneration = 0;
    #closing?: Promise<void>;

    private constructor(options: {
        workspaces: IntegrationWorkspaceSessions;
        ledger: A2aLedger;
        metadata: A2aMetadata;
        log?: Pick<Logger, 'error'>;
    }) {
        this.#workspaces = options.workspaces;
        this.#ledger = options.ledger;
        this.#metadata = options.metadata;
        this.#log = options.log;
    }

    public static async create(options: {
        workspaces: IntegrationWorkspaceSessions;
        dataDir: string;
        log?: Pick<Logger, 'error'>;
    }): Promise<A2aService> {
        const ledger = await A2aLedger.create(options.dataDir);

        try {
            const metadata = await ledger.metadata();

            await ledger.recover();

            return new A2aService({ ...options, ledger, metadata });
        } catch (error) {
            ledger.close();

            throw error;
        }
    }

    public status() {
        return {
            enabled: this.#metadata.enabled,
            requireAuthentication: this.#metadata.requireAuthentication,
            status: this.#serviceStatus(),
            loopbackOnly: true,
            anonymousIdentity: this.#metadata.requireAuthentication
                ? null
                : {
                      id: ANONYMOUS_ID,
                      shared: true,
                      description:
                          'All unauthenticated clients share task ownership and message IDs across every published agent.',
                  },
            publications: this.#metadata.publications
                .filter((publication) => publication.active)
                .map((publication) => ({
                    ...publication,
                    available: Boolean(this.#available(publication)),
                })),
            callers: this.#metadata.callers.map(({ digest: _digest, ...caller }) => ({
                ...caller,
                agentIds: [...caller.agentIds],
            })),
            limits: { ...A2A_LIMITS },
        };
    }

    #serviceStatus(): 'closed' | 'error' | 'ready' | 'off' {
        if (this.#closed) {
            return 'closed';
        }

        if (this.#storageFailed || this.#pendingRedactions.size > 0) {
            return 'error';
        }

        return this.#metadata.enabled ? 'ready' : 'off';
    }

    async #serialize<T>(action: () => Promise<T>, protocol = false): Promise<T> {
        if (this.#closed || this.#storageFailed || (protocol && this.#pendingRedactions.size > 0)) {
            throw new RouteError('A2A service is unavailable.', 503);
        }

        const operation = (protocol ? this.#protocolOperation : this.#operation)
            .catch(() => undefined)
            .then(async () => {
                if (this.#closed || this.#storageFailed || (protocol && this.#pendingRedactions.size > 0)) {
                    throw new RouteError('A2A service is unavailable.', 503);
                }

                return action();
            });

        if (protocol) {
            this.#protocolOperation = operation;
        } else {
            this.#operation = operation;
        }

        return operation;
    }

    async #saveMetadata(metadata: A2aMetadata): Promise<void> {
        await this.#ledger.saveMetadata(metadata);
        this.#metadata = metadata;
    }

    public async configure(input: { enabled: boolean; requireAuthentication: boolean }) {
        const result = configurationSchema.safeParse(input);

        if (!result.success) {
            throw new RouteError('Invalid A2A configuration.', 400);
        }

        return this.#serialize(async () => {
            await this.#saveMetadata({ ...this.#metadata, ...result.data });

            return this.status();
        });
    }

    public async publish(input: { id: string; workspacePath: string; name: string; internalAgentId?: string }) {
        const result = publishSchema.safeParse(input);

        if (!result.success) {
            throw new RouteError('Invalid A2A publication.', 400);
        }

        return this.#serialize(async () => {
            const publication = { ...result.data, active: true };

            await this.#refreshBinding(publication);

            if (!this.#available(publication)) {
                throw new RouteError(
                    'Publish only an open named trusted workspace and an available configured agent.',
                    404,
                );
            }

            const existing = this.#metadata.publications.find((candidate) => candidate.id === publication.id);

            if (existing && existing.workspacePath !== publication.workspacePath) {
                throw new RouteError('A publication ID cannot be reassigned to a different workspace.', 400);
            }

            const activePublications = this.#metadata.publications.filter((candidate) => candidate.active).length;

            if (!existing?.active && activePublications >= A2A_LIMITS.publications) {
                throw new RouteError('A2A publication capacity reached.', 400);
            }

            const publications = this.#metadata.publications.filter((candidate) => candidate.id !== publication.id);

            await this.#saveMetadata({ ...this.#metadata, publications: [...publications, publication] });

            return this.status();
        });
    }

    public async unpublish(id: string) {
        if (!agentIdSchema.safeParse(id).success) {
            throw new RouteError('Invalid A2A publication ID.', 400);
        }

        return this.#serialize(async () => {
            const publications = this.#metadata.publications.map((publication) =>
                publication.id === id ? { ...publication, active: false } : publication,
            );

            await this.#saveMetadata({ ...this.#metadata, publications });

            return this.status();
        });
    }

    public async issueCaller(input: { name: string; agentIds: string[] }) {
        const result = issueSchema.safeParse(input);

        if (!result.success) {
            throw new RouteError('Invalid A2A caller.', 400);
        }

        return this.#serialize(async () => {
            const agentIds = [...new Set(result.data.agentIds)];

            if (
                agentIds.some(
                    (id) =>
                        !this.#metadata.publications.some((publication) => publication.active && publication.id === id),
                )
            ) {
                throw new RouteError('Caller allowlist must name published agents.', 400);
            }

            const activeCallers = this.#metadata.callers.filter((caller) => !caller.revoked).length;

            if (activeCallers >= A2A_LIMITS.callers) {
                throw new RouteError('A2A caller capacity reached.', 400);
            }

            const token = `htp_a2a_${randomBytes(32).toString('base64url')}`;
            const caller = {
                id: randomUUID(),
                name: result.data.name,
                agentIds,
                digest: digest(token),
                createdAt: new Date().toISOString(),
                revoked: false,
            };

            await this.#saveMetadata({ ...this.#metadata, callers: [...this.#metadata.callers, caller] });
            const { digest: _digest, ...metadata } = caller;

            return { ...metadata, agentIds: [...metadata.agentIds], token };
        });
    }

    public async revokeCaller(id: string) {
        if (!z.uuid().safeParse(id).success) {
            throw new RouteError('Invalid A2A caller ID.', 400);
        }

        return this.#serialize(async () => {
            const callers = this.#metadata.callers.map((caller) =>
                caller.id === id ? { ...caller, revoked: true } : caller,
            );

            await this.#saveMetadata({ ...this.#metadata, callers });

            return this.status();
        });
    }

    #availableWorkspace(publication: A2aPublication): OpenWorkspace | undefined {
        const workspace = this.#workspaces.find(publication.workspacePath);

        return workspace?.path === publication.workspacePath && workspace.name.trim() && workspace.trusted
            ? workspace
            : undefined;
    }

    #available(publication: A2aPublication): OpenWorkspace | undefined {
        const workspace = this.#availableWorkspace(publication);

        if (!workspace || publication.internalAgentId === undefined) {
            return workspace;
        }

        const agent = workspace.customizations.agents.find((candidate) => candidate.id === publication.internalAgentId);
        const mode = workspace.built.modes.find((candidate) => candidate.id === publication.internalAgentId);

        return agent && !agent.error && !agent.disabledByUser && mode?.metadata?.kind === 'custom-agent'
            ? workspace
            : undefined;
    }

    async #refreshBinding(publication: A2aPublication): Promise<void> {
        const workspace = this.#availableWorkspace(publication);

        if (workspace && publication.internalAgentId !== undefined) {
            await this.#workspaces.refresh(workspace);
        }
    }

    /** Only the two documented protocol routes are exposed; this is not an admin router. */
    public async handle(request: Request): Promise<Response> {
        if (this.#closed || !this.#metadata.enabled) {
            return json({ error: 'Not found' }, 404);
        }

        const route = protocolRoute(request);

        if (route instanceof Response) {
            return route;
        }

        const { card, agentId, origin } = route;

        // Protocol readers and queued requests have their own bound; local controls never share it.
        if (this.#pending >= A2A_LIMITS.pendingRequests) {
            return card
                ? json({ error: 'A2A service unavailable' }, 503)
                : rpcFailure(null, -32003, 'A2A request capacity reached.');
        }

        this.#pending++;
        let id: unknown = null;

        try {
            const initialCaller = authorizeCaller(this.#metadata, request, agentId);

            if (typeof initialCaller !== 'string') {
                return initialCaller;
            }

            // Start the deadline on arrival, not when a slow predecessor releases the queue.
            const body = card ? undefined : envelopeSchema.safeParse(await readBody(request));

            if (body && !body.success) {
                throw new RpcError(-32600, 'Invalid JSON-RPC request.');
            }

            id = body?.data.id ?? null;

            return await this.#serialize(async () => {
                if (!this.#metadata.enabled) {
                    return json({ error: 'Not found' }, 404);
                }

                const caller = authorizeCaller(this.#metadata, request, agentId);

                if (typeof caller !== 'string') {
                    return caller;
                }

                const publication = this.#metadata.publications.find(
                    (candidate) => candidate.active && candidate.id === agentId,
                );

                if (card) {
                    if (!publication || !this.#available(publication)) {
                        return json({ error: 'Not found' }, 404);
                    }

                    return json(agentCard(publication, origin, this.#metadata.requireAuthentication));
                }

                if (!publication || !body?.success) {
                    throw new RpcError(-32001, 'Agent or task is inaccessible.');
                }

                const redactionGeneration = this.#redactionGeneration;
                const admitted = () =>
                    !this.#closed &&
                    !this.#storageFailed &&
                    this.#pendingRedactions.size === 0 &&
                    this.#redactionGeneration === redactionGeneration &&
                    this.#metadata.enabled &&
                    authorizeCaller(this.#metadata, request, agentId) === caller &&
                    this.#metadata.publications.some((candidate) => candidate === publication && candidate.active);
                const result = await this.#rpc(caller, publication, body.data.method, body.data.params, admitted);
                const currentCaller = authorizeCaller(this.#metadata, request, agentId);

                if (typeof currentCaller !== 'string') {
                    return currentCaller;
                }

                if (!admitted()) {
                    throw new RpcError(-32001, 'Agent or task is inaccessible.');
                }

                return json({ jsonrpc: '2.0', id, result });
            }, true);
        } catch (error) {
            if (card) {
                return json({ error: 'A2A service unavailable' }, 503);
            }

            if (error instanceof RpcError) {
                return rpcFailure(id, error.code, error.message);
            }

            this.#log?.error('A2A request failed. Details withheld to protect credentials and session data.');

            return rpcFailure(id, -32603, 'A2A operation failed. No automatic retry or replay was performed.');
        } finally {
            this.#pending--;
        }
    }

    async #rpc(
        callerId: string,
        publication: A2aPublication,
        method: string,
        params: unknown,
        admitted: () => boolean,
    ) {
        if (method === 'message/send') {
            const parsed = sendSchema.safeParse(params);

            if (!parsed.success) {
                throw new RpcError(-32602, 'Only a new text-only user message is supported.');
            }

            const content = parsed.data.message.parts.map((part) => part.text).join('');

            if (!content.trim() || content.length > A2A_LIMITS.textCharacters) {
                throw new RpcError(-32602, 'Message text is empty or exceeds the limit.');
            }

            return taskView(await this.#send(callerId, publication, parsed.data.message.messageId, content, admitted));
        }

        if (method !== 'tasks/get' && method !== 'tasks/cancel') {
            throw new RpcError(-32601, 'Method not supported.');
        }

        const parsed = taskParamsSchema.safeParse(params);

        if (!parsed.success) {
            throw new RpcError(-32602, 'A task ID is required.');
        }

        await this.#writes.get(parsed.data.id);
        const task = await this.#ledger.get(parsed.data.id);

        if (task?.callerId !== callerId || task.agentId !== publication.id) {
            throw new RpcError(-32001, 'Agent or task is inaccessible.');
        }

        if (!admitted()) {
            throw new RpcError(-32001, 'Agent or task is inaccessible.');
        }

        if (method === 'tasks/cancel' && !terminal(task.state)) {
            await this.#cancel(task, publication, admitted);
            const saved = await this.#ledger.get(task.id);

            if (!saved) {
                throw new RpcError(-32603, 'Task persistence is unavailable.');
            }

            return taskView(saved);
        }

        return taskView(task);
    }

    async #send(
        callerId: string,
        publication: A2aPublication,
        messageId: string,
        content: string,
        admitted: () => boolean,
    ): Promise<A2aTask> {
        const contentDigest = digest(content);
        const original = await this.#ledger.original(callerId, publication.id, messageId);

        if (original) {
            if (original.contentDigest !== contentDigest) {
                throw new RpcError(-32009, 'Message ID was already used with different text.');
            }

            if ('expired' in original) {
                throw new RpcError(
                    -32010,
                    'The original task result expired. This message ID remains reserved and will not execute again.',
                );
            }

            await this.#writes.get(original.id);

            return (await this.#ledger.get(original.id)) ?? original;
        }

        await this.#refreshBinding(publication);
        const workspace = this.#available(publication);

        if (!workspace || !(await this.#ledger.capacity()) || !admitted()) {
            throw new RpcError(-32003, 'Workspace unavailable or A2A task capacity reached.');
        }

        const task: A2aTask = {
            id: randomUUID(),
            callerId,
            agentId: publication.id,
            messageId,
            contentDigest,
            workspacePath: publication.workspacePath,
            resourceId: workspace.resourceId,
            sessionId: null,
            state: 'submitted',
            statusMessage: 'Task accepted. Execution has not completed.',
            output: '',
            timestamp: new Date().toISOString(),
        };

        // The durable reservation precedes session creation, whose startup hooks can execute work.
        await this.#ledger.reserve(task);

        try {
            if (!admitted() || this.#available(publication) !== workspace) {
                throw new Error('Published agent changed before session creation.');
            }

            const session = await this.#workspaces.createSession({
                workspacePath: publication.workspacePath,
                ...(publication.internalAgentId !== undefined ? { modeId: publication.internalAgentId } : {}),
            });

            if (session.workspacePath !== publication.workspacePath || !session.id) {
                throw new Error('Workspace session association mismatch.');
            }

            Object.assign(task, { sessionId: session.id, state: 'working', statusMessage: 'Task is working.' });

            try {
                await this.#ledger.save(task);
            } catch (error) {
                this.#storageFailed = true;

                throw error;
            }

            if (
                !admitted() ||
                this.#available(publication) !== workspace ||
                (await this.#ledger.get(task.id))?.sessionId !== session.id
            ) {
                throw new Error('Published workspace or session changed during task creation.');
            }

            await this.#workspaces.sendMessage(
                publication.workspacePath,
                session.id,
                content,
                {
                    beforeDispatch: (live, generation) => {
                        if (
                            !admitted() ||
                            this.#available(publication) !== workspace ||
                            (publication.internalAgentId !== undefined &&
                                live.mode.get() !== publication.internalAgentId) ||
                            live.thread.getId() !== session.id ||
                            live.identity.getResourceId() !== task.resourceId ||
                            live.run.isRunning() ||
                            live.approval.isArmed() ||
                            live.suspensions.hasPending()
                        ) {
                            throw new Error('Workspace session is busy or unavailable.');
                        }

                        // Deliberately synchronous: no await may leave a window before the first native event.
                        this.#watch(task, workspace, live, generation);
                    },
                },
                { routeUserTurn: true },
            );
            await this.#writes.get(task.id);
        } catch (error) {
            if (this.#storageFailed) {
                throw error;
            }

            await this.#transition(
                task.id,
                'failed',
                'Task could not be dispatched safely. Execution may have started during session creation; it will not be retried automatically.',
            );

            throw new RpcError(
                -32003,
                'Workspace task could not be dispatched safely. Retry the same message ID to inspect its saved state.',
            );
        }

        const saved = await this.#ledger.get(task.id);

        if (!saved) {
            throw new RpcError(-32603, 'Task persistence is unavailable.');
        }

        return saved;
    }

    #watch(task: A2aTask, workspace: OpenWorkspace, session: Session, dispatchGeneration: number): void {
        const watcher: Watcher = {
            session,
            workspacePath: task.workspacePath,
            answer: '',
            truncated: false,
            ended: false,
            nativeStarted: false,
            generation: 0,
            dispatchGeneration,
            unsubscribe: () => undefined,
        };

        this.#watchers.set(task.id, watcher);
        watcher.unsubscribe = session.subscribe((event) => {
            if (this.#closed || this.#storageFailed) {
                return;
            }

            handleWatcherEvent(watcher, event, {
                runStatus: () => this.#workspaces.runStatus(workspace, task.sessionId!),
                transition: (state, message) => this.#transition(task.id, state, message),
                update: (state, message, output) => this.#update(task.id, state, message, output),
                write: (action) => this.#write(task.id, action),
                background: (write) => this.#background(write),
            });
        });
    }

    #background(write: Promise<void>): void {
        void write.catch(() => {
            this.#storageFailed = true;
            this.#log?.error(
                'A2A task state persistence failed. New protocol access is blocked until service restart.',
            );
        });
    }

    #write(id: string, action: () => Promise<void>): Promise<void> {
        const write = (this.#writes.get(id) ?? Promise.resolve()).then(action);

        this.#writes.set(id, write);
        // Retain a rejected chain so later requests cannot acknowledge stale state.
        void write.then(
            () => {
                if (this.#writes.get(id) === write) {
                    this.#writes.delete(id);
                }
            },
            () => undefined,
        );

        return write;
    }

    #transition(id: string, state: A2aTaskState, message: string): Promise<void> {
        return this.#write(id, () => this.#update(id, state, message));
    }

    async #update(id: string, state: A2aTaskState, statusMessage: string, output?: string): Promise<void> {
        const task = await this.#ledger.get(id);

        if (
            !task ||
            terminal(task.state) ||
            (task.state === state && task.statusMessage === statusMessage && output === undefined)
        ) {
            return;
        }

        task.state = state;
        task.statusMessage = statusMessage;
        task.timestamp = new Date().toISOString();

        if (output !== undefined) {
            task.output = output;
        }

        await this.#ledger.save(task);

        if (terminal(state)) {
            this.#watchers.get(id)?.unsubscribe();
            this.#watchers.delete(id);
        }
    }

    async #cancel(task: A2aTask, publication: A2aPublication, admitted: () => boolean): Promise<void> {
        const workspace = this.#availableWorkspace(publication);

        if (workspace?.resourceId !== task.resourceId || workspace.path !== task.workspacePath || !task.sessionId) {
            throw new RpcError(-32003, 'Workspace unavailable for cancellation.');
        }

        try {
            const watcher = this.#watchers.get(task.id);

            if (!watcher) {
                throw new Error('Task no longer owns a live session.');
            }

            const aborted = await this.#workspaces.abortSessionIf(
                workspace,
                task.sessionId,
                (live) =>
                    admitted() &&
                    this.#watchers.get(task.id) === watcher &&
                    live === watcher.session &&
                    this.#availableWorkspace(publication) === workspace &&
                    live.thread.getId() === task.sessionId &&
                    live.identity.getResourceId() === task.resourceId &&
                    this.#workspaces.dispatchGeneration(live) === watcher.dispatchGeneration,
            );

            if (!aborted) {
                throw new Error('Task no longer owns the current dispatch.');
            }
        } catch {
            throw new RpcError(-32003, 'Cancellation failed; cancellation was not acknowledged.');
        }

        // An agent_end can arrive synchronously during abort, or while awaiting it. Queue behind it.
        await this.#transition(task.id, 'canceled', 'Task canceled through Harness the Power.');
    }

    /** Parent must await this before acknowledging deletion of the associated local conversation. */
    public sessionDeleted(workspacePath: string, sessionId: string): Promise<void> {
        return this.#serialize(async () => {
            for (const [id, watcher] of this.#watchers) {
                if (watcher.workspacePath === workspacePath && watcher.session.thread.getId() === sessionId) {
                    watcher.unsubscribe();
                    this.#watchers.delete(id);
                }
            }

            const key = JSON.stringify([workspacePath, sessionId]);

            this.#pendingRedactions.add(key);
            this.#redactionGeneration++;
            await this.#ledger.redactSession(workspacePath, sessionId);
            this.#pendingRedactions.delete(key);
        });
    }

    public close(): Promise<void> {
        if (!this.#closing) {
            this.#closed = true;
            this.#closing = this.#close();
        }

        return this.#closing;
    }

    async #close(): Promise<void> {
        const errors: unknown[] = [];

        // Queued invalid requests are not cleanup failures, but both queues must finish first.
        await Promise.allSettled([this.#operation, this.#protocolOperation]);

        for (const watcher of this.#watchers.values()) {
            try {
                watcher.unsubscribe();
            } catch (error) {
                errors.push(error);
            }
        }

        this.#watchers.clear();
        const writes = await Promise.allSettled(this.#writes.values());

        for (const result of writes) {
            if (result.status === 'rejected') {
                errors.push(result.reason);
            }
        }

        try {
            await this.#ledger.recover();
        } catch (error) {
            errors.push(error);
        }

        try {
            this.#ledger.close();
        } catch (error) {
            errors.push(error);
        }

        if (errors.length) {
            throw new AggregateError(errors, 'A2A cleanup failed after all task writes settled.');
        }
    }
}
