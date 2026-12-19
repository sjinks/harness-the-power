import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createMemoryState } from '@chat-adapter/state-memory';
import type { AgentControllerEvent, Session } from '@mastra/core/agent-controller';
import { type AdapterPostableMessage, Chat, ConsoleLogger } from 'chat';
import { z } from 'zod';
import { DeliveryTelegramAdapter, TelegramDeliveryError } from './telegram-delivery.js';
import type { TelegramSettingsView } from '../shared/telegram.js';
import type { Logger } from './log.js';
import { isSteeringInterruption } from './steering.js';
import { TelegramProgress, type TelegramReply } from './telegram-progress.js';
import { RouteError, stringifyJson } from './util.js';
import type { OpenWorkspace, WorkspaceManager } from './workspaces.js';

const senderIdSchema = z
    .string()
    .trim()
    .regex(/^[1-9]\d{0,15}$/u);
const settingsSchema = z
    .object({
        enabled: z.boolean(),
        senderIds: z.array(senderIdSchema).optional(),
        senderId: z.union([senderIdSchema, z.literal('')]).optional(),
        workspacePath: z.string(),
        modeId: z.string().min(1),
        botToken: z
            .string()
            .trim()
            .regex(/^(?:\d+:[\w-]+)?$/u)
            .optional(),
    })
    .transform(({ senderId, senderIds, ...settings }) => ({
        ...settings,
        senderIds: [...new Set(senderIds ?? (senderId ? [senderId] : []))],
    }));
type Settings = z.infer<typeof settingsSchema>;
type TelegramRequest = { kind: 'new' } | { kind: 'message' | 'review'; content: string };
type ToolApproval = Extract<AgentControllerEvent, { type: 'tool_approval_required' }>;
interface PendingApproval {
    owner: string;
    telegramThreadId: string;
    toolCallId: string;
    session: Session;
}
interface Connection {
    chat: Chat;
    adapter: DeliveryTelegramAdapter;
    lifetime: AbortController;
    jobs: Map<string, () => void>;
    approvals: Map<string, PendingApproval>;
}

const DEFAULTS: Settings = { enabled: false, senderIds: [], workspacePath: '', modeId: 'build' };
const MAX_TASKS = 4;
const REVIEW_COMMAND = { command: 'review', description: 'Review a pull request, merge request, or diff' };
const BOT_COMMANDS = [{ command: 'new', description: 'Start a fresh agent conversation' }, REVIEW_COMMAND];
const COMMAND_MESSAGE = z.object({
    message_id: z.number().int().positive(),
    date: z.number(),
    chat: z.object({ id: z.number(), type: z.literal('private') }),
});

function watchTask(
    session: Session,
    progress: TelegramProgress,
    finish: () => void,
    approvalCard: (event: ToolApproval) => AdapterPostableMessage,
    closeApproval: (toolCallId: string) => void,
): () => void {
    let answer = '';
    let assistantMessageId: string | undefined;
    let waiting = false;
    let ended = false;
    const approvals = new Set<string>();
    const tools = new Map<string, string>();
    const reportActivity = (otherwise: string): void => {
        const state = session.displayState.get();
        if (state.pendingApprovals.size > 0 || state.pendingSuspensions.size > 0) {
            progress.pause();
            return;
        }
        if (waiting) {
            waiting = false;
            progress.reply('Work resumed.');
        }
        const currentTool = tools.values().next().value;
        progress.working(currentTool ? `Running ${currentTool.replaceAll('_', ' ')}.` : otherwise);
    };
    return session.subscribe((event) => {
        if (ended) {
            return;
        }
        if (isSteeringInterruption(event)) {
            for (const toolCallId of approvals) {
                closeApproval(toolCallId);
            }
            approvals.clear();
            tools.clear();
            answer = '';
            assistantMessageId = undefined;
            waiting = false;
            progress.working('Applying the steering message.');
            return;
        }
        if (event.type === 'agent_start' || event.type === 'tool_start') {
            if (event.type === 'tool_start') {
                approvals.delete(event.toolCallId);
                closeApproval(event.toolCallId);
                tools.set(event.toolCallId, event.toolName);
            }
            reportActivity('Waiting for the model to respond.');
        } else if (event.type === 'tool_end') {
            approvals.delete(event.toolCallId);
            closeApproval(event.toolCallId);
            tools.delete(event.toolCallId);
            reportActivity('Waiting for the model to respond.');
        } else if (event.type === 'message_start' && event.message.role === 'assistant') {
            assistantMessageId = event.message.id;
            answer = '';
        } else if (
            event.type === 'message_update' &&
            event.id === assistantMessageId &&
            event.event.type === 'text-delta'
        ) {
            answer += event.event.delta;
            reportActivity('Writing a response.');
        } else if (event.type === 'tool_approval_required') {
            approvals.add(event.toolCallId);
            waiting = true;
            progress.pause();
            progress.reply(approvalCard(event));
        } else if (event.type === 'tool_suspended' || (event.type === 'agent_end' && event.reason === 'suspended')) {
            progress.pause();
            if (!waiting) {
                waiting = true;
                progress.reply(
                    'The agent is waiting for input or approval. Open its session in Harness the Power to continue.',
                );
            }
        } else if (event.type === 'agent_end' || event.type === 'error') {
            ended = true;
            finish();
            if (event.type === 'agent_end' && event.reason === 'complete') {
                const markdown = answer.trim();
                progress.reply(
                    markdown ? { markdown } : 'Task completed. See the session in Harness the Power for details.',
                );
            } else {
                progress.reply('The task ended early. See its session in Harness the Power for details.');
            }
        }
    });
}

export class TelegramService {
    readonly #file: string;
    readonly #scratchPath: string;
    readonly #workspaces: WorkspaceManager;
    readonly #log: Logger;
    readonly #apiUrl: string;
    #settings: Settings;
    #status: TelegramSettingsView['status'] = 'off';
    #error?: string;
    readonly #deliveryFailures: NonNullable<TelegramSettingsView['deliveryFailures']> = [];
    #connection?: Connection;
    #openingScratch?: Promise<OpenWorkspace>;
    #operation = Promise.resolve();
    #closed = false;

    public constructor(file: string, workspaces: WorkspaceManager, log: Logger, apiUrl = 'https://api.telegram.org') {
        this.#file = file;
        this.#scratchPath = resolve(dirname(file), 'telegram-scratch');
        this.#workspaces = workspaces;
        this.#log = log;
        this.#apiUrl = apiUrl;
        try {
            this.#settings = settingsSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
        } catch {
            this.#settings = DEFAULTS;
        }
    }

    public view(): TelegramSettingsView {
        const { botToken, ...settings } = this.#settings;
        return {
            ...settings,
            scratchWorkspacePath: this.#scratchPath,
            tokenConfigured: Boolean(botToken),
            status: this.#status,
            error: this.#error,
            deliveryFailures: structuredClone(this.#deliveryFailures),
        };
    }

    public openScratchWorkspace(): Promise<OpenWorkspace> {
        this.#openingScratch ??= mkdir(this.#scratchPath, { recursive: true, mode: 0o700 })
            .then(() => this.#workspaces.open(this.#scratchPath))
            .catch(() => {
                throw new RouteError(
                    'Could not open the Telegram scratch workspace. Check its folder permissions.',
                    503,
                );
            })
            .finally(() => {
                this.#openingScratch = undefined;
            });
        return this.#openingScratch;
    }

    public start(): Promise<void> {
        return this.#enqueue(() => this.#connect());
    }

    public async configure(input: unknown): Promise<TelegramSettingsView> {
        const parsed = settingsSchema.safeParse(input);
        if (!parsed.success) {
            throw new RouteError('Enter numeric Telegram user IDs and a valid BotFather token.', 400);
        }
        await this.#enqueue(async () => {
            const settings = { ...parsed.data, botToken: parsed.data.botToken ?? this.#settings.botToken };
            if (settings.enabled && (settings.senderIds.length === 0 || !settings.botToken)) {
                throw new RouteError(
                    'Enabling Telegram requires a bot token and at least one allowed Telegram user ID.',
                    400,
                );
            }
            if (isDeepStrictEqual(settings, this.#settings) && this.#status !== 'error') {
                return;
            }
            const temporary = `${this.#file}.${randomUUID()}.tmp`;
            mkdirSync(dirname(this.#file), { recursive: true });
            try {
                writeFileSync(temporary, JSON.stringify(settings, null, 2), { mode: 0o600, flag: 'wx' });
                renameSync(temporary, this.#file);
            } finally {
                rmSync(temporary, { force: true });
            }
            await this.#disconnect();
            this.#settings = settings;
            await this.#connect();
        });
        return this.view();
    }

    public async shutdown(): Promise<void> {
        this.#closed = true;
        this.#connection?.lifetime.abort();
        await this.#enqueue(() => this.#disconnect());
    }

    #enqueue(run: () => Promise<void>): Promise<void> {
        const operation = this.#operation.then(run);
        this.#operation = operation.catch(() => undefined);
        return operation;
    }

    #isClosed(): boolean {
        return this.#closed;
    }

    async #connect(): Promise<void> {
        const { enabled, senderIds, botToken } = this.#settings;
        this.#status = 'off';
        this.#error = undefined;
        if (this.#isClosed() || !enabled || senderIds.length === 0 || !botToken) {
            return;
        }
        this.#status = 'starting';
        try {
            // Check before polling. An existing bot webhook belongs to its owner and is never removed here.
            const response = await fetch(`${this.#apiUrl}/bot${botToken}/getWebhookInfo`, {
                signal: AbortSignal.timeout(8_000),
                redirect: 'error',
            });
            const webhook = z.object({ ok: z.literal(true), result: z.object({ url: z.string() }) });
            const result = webhook.safeParse(await response.json());
            if (!response.ok || !result.success) {
                throw new RouteError('Telegram rejected the bot token or could not verify the bot.', 400);
            }
            if (result.data.result.url) {
                throw new RouteError('This bot has a webhook. Use a bot configured for polling.', 409);
            }
            if (this.#isClosed()) {
                return;
            }
            const lifetime = new AbortController();
            const adapter = new DeliveryTelegramAdapter(
                {
                    botToken,
                    apiUrl: this.#apiUrl,
                    allowedUserIds: senderIds,
                    mode: 'polling',
                    longPolling: { deleteWebhook: false, allowedUpdates: ['message', 'callback_query'] },
                    longMessages: 'split',
                    logger: new ConsoleLogger('silent'),
                },
                lifetime.signal,
                this.#log,
            );
            const chat = new Chat({
                userName: 'Harness the Power',
                adapters: { telegram: adapter },
                state: createMemoryState(),
                concurrency: 'queue',
                logger: 'silent',
            });
            const connection: Connection = {
                chat,
                adapter,
                lifetime,
                jobs: new Map(),
                approvals: new Map(),
            };
            this.#connection = connection;
            const startedAt = Math.floor(Date.now() / 1_000) * 1_000;
            const allowed = new Set(senderIds);
            const botId = botToken.split(':', 1)[0];
            chat.onDirectMessage(async (thread, message) => {
                const owner = message.author.userId;
                if (
                    !allowed.has(owner) ||
                    adapter.decodeThreadId(thread.id).chatId !== owner ||
                    message.author.isBot ||
                    message.metadata.dateSent.getTime() < startedAt
                ) {
                    return;
                }
                const content = message.text.trim();
                if (content && !connection.lifetime.signal.aborted) {
                    await this.#accept(
                        connection,
                        owner,
                        botId,
                        thread.id,
                        content === '/new' ? { kind: 'new' } : { kind: 'message', content },
                        async (reply) => {
                            await adapter.postMessage(thread.id, reply, message.id);
                        },
                        (emoji) => adapter.addReaction(thread.id, message.id, emoji),
                    );
                }
            });
            chat.onSlashCommand(['/new', '/review'], async (event) => {
                const message = COMMAND_MESSAGE.safeParse(event.raw);
                const owner = event.user.userId;
                if (
                    allowed.has(owner) &&
                    !event.user.isBot &&
                    message.success &&
                    String(message.data.chat.id) === owner &&
                    message.data.date * 1000 >= startedAt
                ) {
                    const send: TelegramReply = async (reply) => {
                        await adapter.postMessage(event.channel.id, reply);
                    };
                    if (event.command === '/review' && !event.text.trim()) {
                        await this.#deliver(
                            connection,
                            event.channel.id,
                            'Send /review followed by a pull request or merge request link, a diff, or a readable patch path.',
                            send,
                        );
                        return;
                    }
                    await this.#accept(
                        connection,
                        owner,
                        botId,
                        event.channel.id,
                        event.command === '/review' ? { kind: 'review', content: event.text } : { kind: 'new' },
                        send,
                        (emoji) => adapter.addReaction(event.channel.id, String(message.data.message_id), emoji),
                    );
                }
            });
            chat.onAction(['approve', 'deny'], async (event) => {
                if (
                    connection.lifetime.signal.aborted ||
                    !event.thread?.isDM ||
                    event.user.isBot ||
                    !allowed.has(event.user.userId) ||
                    !event.value
                ) {
                    return;
                }
                const approval = connection.approvals.get(event.value);
                if (approval?.owner !== event.user.userId || approval.telegramThreadId !== event.threadId) {
                    return;
                }
                // Consume before dispatch so two taps cannot answer the same request twice.
                connection.approvals.delete(event.value);
                const accepted = approval.session.respondToToolApproval({
                    toolCallId: approval.toolCallId,
                    decision: event.actionId === 'approve' ? 'approve' : 'decline',
                }).accepted;
                if (!accepted) {
                    const thread = event.thread;
                    await this.#deliver(
                        connection,
                        event.threadId,
                        'That approval is no longer pending.',
                        async (reply) => {
                            await thread.post(reply);
                        },
                    );
                }
            });
            await chat.initialize();
            this.#status = 'polling';
            await this.#registerCommands(botToken, connection.lifetime.signal).catch(() => {
                if (!connection.lifetime.signal.aborted) {
                    this.#log.warn('Could not register the Telegram command menu');
                }
            });
        } catch (error) {
            await this.#disconnect();
            this.#status = 'error';
            this.#error = error instanceof RouteError ? error.message : 'Could not connect to Telegram.';
        }
    }

    async #registerCommands(botToken: string, lifetime: AbortSignal): Promise<void> {
        const signal = AbortSignal.any([lifetime, AbortSignal.timeout(5_000)]);
        const baseUrl = `${this.#apiUrl}/bot${botToken}`;
        const response = await fetch(`${baseUrl}/getMyCommands`, { signal, redirect: 'error' });
        const command = z.object({ command: z.string(), description: z.string() });
        const { result: commands } = z
            .object({ ok: z.literal(true), result: z.array(command) })
            .parse(await response.json());
        const missing = BOT_COMMANDS.filter((entry) => !commands.some(({ command }) => command === entry.command));
        const next = commands.map((entry) =>
            entry.command === REVIEW_COMMAND.command &&
            entry.description === 'Review a GitHub PR or diff in a fresh session'
                ? REVIEW_COMMAND
                : entry,
        );
        next.push(...missing);
        if (isDeepStrictEqual(next, commands)) {
            return;
        }
        const updated = await fetch(`${baseUrl}/setMyCommands`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ commands: next }),
            signal,
            redirect: 'error',
        });
        z.object({ ok: z.literal(true), result: z.literal(true) }).parse(await updated.json());
    }

    async #disconnect(): Promise<void> {
        const connection = this.#connection;
        this.#connection = undefined;
        if (connection) {
            connection.lifetime.abort();
            for (const stop of connection.jobs.values()) {
                stop();
            }
            await connection.chat.shutdown().catch(() => this.#log.warn('Could not stop Telegram polling'));
        }
    }

    async #deliver(
        connection: Connection,
        threadId: string,
        message: AdapterPostableMessage,
        send: TelegramReply,
    ): Promise<void> {
        if (connection.lifetime.signal.aborted) {
            this.#log.info('Telegram delivery cancelled before sending');
            return;
        }
        try {
            await send(message);
        } catch (error) {
            const reason = error instanceof TelegramDeliveryError ? error.classification : 'permanent';
            if (reason === 'cancelled') {
                return;
            }
            this.#deliveryFailures.push({
                id: randomUUID(),
                threadId,
                message: typeof message === 'string' ? message : JSON.stringify(message),
                reason,
            });
            // Keep the most recent failures available through the settings API without unbounded growth.
            if (this.#deliveryFailures.length > 20) {
                this.#deliveryFailures.shift();
            }
            this.#log.warn('Telegram reply retained after delivery failure', { classification: reason });
        }
    }

    async #accept(
        connection: Connection,
        owner: string,
        botId: string,
        telegramThreadId: string,
        request: TelegramRequest,
        send: TelegramReply,
        acknowledge: (emoji: string) => Promise<void>,
    ): Promise<void> {
        const post: TelegramReply = (text) => this.#deliver(connection, telegramThreadId, text, send);
        if (connection.lifetime.signal.aborted) {
            return;
        }
        if (connection.jobs.has(owner)) {
            await post('Finish the current turn before sending another message.');
            return;
        }
        if (connection.jobs.size >= MAX_TASKS) {
            await post('The app already has four Telegram tasks in progress. Try again after one finishes.');
            return;
        }
        const { workspacePath, modeId: configuredMode } = this.#settings;
        const useScratch = workspacePath === this.#scratchPath;
        const openWorkspace = useScratch ? undefined : this.#workspaces.find(workspacePath || undefined);
        if (!useScratch && !openWorkspace) {
            await post('Open the workspace selected in Telegram settings before sending a task.');
            return;
        }
        // Reserve the slot before asynchronous workspace refresh and session creation.
        const progress = new TelegramProgress(post);
        const reset = request.kind === 'new';
        let unsubscribe: (() => void) | undefined;
        const reactionLifetime = new AbortController();
        const finish = () => {
            reactionLifetime.abort();
            progress.pause();
            unsubscribe?.();
            for (const [id, approval] of connection.approvals) {
                if (approval.owner === owner) {
                    connection.approvals.delete(id);
                }
            }
            connection.jobs.delete(owner);
        };
        connection.jobs.set(owner, finish);
        if (!reset) {
            const react = (emoji: string) =>
                connection.adapter.withSignal(reactionLifetime.signal, () => acknowledge(emoji));
            void react('👀').catch(async (error: unknown) => {
                const isCurrent = () => !connection.lifetime.signal.aborted && connection.jobs.get(owner) === finish;
                if (!isCurrent()) {
                    return;
                }
                const invalidReaction = error instanceof Error && /\bREACTION_INVALID\b/u.test(error.message);
                let reason = 'Unknown error';
                if (invalidReaction) {
                    reason = 'REACTION_INVALID';
                } else if (error instanceof Error) {
                    reason = error.name;
                }
                this.#log.warn('Could not react to the Telegram message', {
                    reason,
                });
                if (invalidReaction) {
                    try {
                        await react('👍');
                        return;
                    } catch {
                        // Some chats restrict all bot reactions. Send an acknowledgement in the chat instead.
                    }
                }
                if (isCurrent()) {
                    progress.reply('Received. Working on it.');
                }
            });
            progress.working('Preparing the agent session.');
        }
        try {
            const workspace = openWorkspace ?? (await this.openScratchWorkspace());
            connection.lifetime.signal.throwIfAborted();
            await this.#workspaces.refresh(workspace);
            const conversationFor = (modeId: string) => `${botId}:${owner}:${modeId}`;
            const configuredConversation = conversationFor(configuredMode);
            const reviewConversation = conversationFor('review');
            const threadsFor = (telegramConversation: string) =>
                workspace.built.controller.queryThreads({
                    resourceId: workspace.resourceId,
                    metadata: { telegramConversation },
                });
            const [regular, reviews] =
                request.kind === 'message'
                    ? await Promise.all([
                          threadsFor(configuredConversation),
                          configuredMode === 'review' ? [] : threadsFor(reviewConversation),
                      ])
                    : [[], []];
            const threads = [
                ...regular,
                ...reviews.filter(({ metadata }) => {
                    // Older Review sessions have only a telegramConversation tag.
                    const startedFrom = metadata?.telegramReviewFrom;
                    return startedFrom === undefined || startedFrom === configuredConversation;
                }),
            ];
            // Desktop activity on an older session must not change where Telegram follow-ups go.
            threads.sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime());
            const latest = threads.at(0);
            const followsReview = latest?.metadata?.telegramConversation === reviewConversation;
            const modeId = request.kind === 'review' || followsReview ? 'review' : configuredMode;
            if (followsReview && configuredMode !== 'review' && latest.metadata?.currentModeId !== 'review') {
                finish();
                progress.reply(
                    'The active review changed modes in Harness the Power. Send /review to start a fresh review or /new to return to your configured mode.',
                );
                return;
            }
            if (
                !workspace.built.modes.some((mode) => mode.id === modeId) ||
                workspace.customizations.agents.some((agent) => agent.id === modeId && agent.disabledByUser)
            ) {
                finish();
                progress.reply(
                    modeId === 'review'
                        ? 'Review mode is unavailable in the selected workspace.'
                        : 'Select an available agent or mode in Telegram settings and try again.',
                );
                return;
            }
            connection.lifetime.signal.throwIfAborted();
            // The router tag identifies the conversation after routing or a manual mode switch.
            // Follow-ups stay with that conversation's current agent until the user starts a new chat.
            const routedConversation =
                modeId === 'agent-router' && latest?.metadata?.telegramConversation === configuredConversation;
            const sessionId =
                latest && (latest.metadata?.currentModeId === modeId || routedConversation)
                    ? latest.id
                    : (
                          await this.#workspaces.createSession(
                              { workspacePath: workspace.path, modeId },
                              {
                                  telegramConversation: conversationFor(modeId),
                                  ...(request.kind === 'review' ? { telegramReviewFrom: configuredConversation } : {}),
                              },
                          )
                      ).id;
            if (reset) {
                await post('New conversation started. Send a message when you’re ready.');
                finish();
                return;
            }
            await this.#workspaces.sendMessage(workspace.path, sessionId, request.content, (live) => {
                connection.lifetime.signal.throwIfAborted();
                const state = live.displayState.get();
                if (state.isRunning || state.pendingApprovals.size || state.pendingSuspensions.size) {
                    throw new RouteError(
                        'Finish the current turn in Harness the Power before sending another message.',
                        409,
                    );
                }
                unsubscribe = watchTask(
                    live,
                    progress,
                    finish,
                    (event) => {
                        const details = stringifyJson(event.args, null, 2) ?? 'No arguments';
                        if (details.length > 2400) {
                            return 'Review the full tool arguments and approve or deny this request in Harness the Power.';
                        }
                        const value = randomUUID();
                        connection.approvals.set(value, {
                            owner,
                            telegramThreadId,
                            session: live,
                            toolCallId: event.toolCallId,
                        });
                        return {
                            type: 'card',
                            title: `${event.toolName} requires approval`,
                            children: [
                                {
                                    type: 'text',
                                    content: details
                                        .split('\n')
                                        .map((line) => `    ${line}`)
                                        .join('\n'),
                                },
                                {
                                    type: 'actions',
                                    children: [
                                        { type: 'button', id: 'approve', value, label: 'Approve once' },
                                        { type: 'button', id: 'deny', value, label: 'Deny' },
                                    ],
                                },
                            ],
                        };
                    },
                    (toolCallId) => {
                        for (const [id, approval] of connection.approvals) {
                            if (approval.session === live && approval.toolCallId === toolCallId) {
                                connection.approvals.delete(id);
                            }
                        }
                    },
                );
            });
        } catch (error) {
            finish();
            progress.reply(
                error instanceof RouteError && (error.status === 409 || error.status === 503)
                    ? error.message
                    : 'The app could not start this task. Check its workspace, agent, and model in Settings.',
            );
        }
    }
}
