import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createMemoryState } from '@chat-adapter/state-memory';
import type { AgentControllerEvent, Session } from '@mastra/core/agent-controller';
import { type AdapterPostableMessage, Chat, ConsoleLogger, type Message } from 'chat';
import { z } from 'zod';
import { DeliveryTelegramAdapter, TelegramDeliveryError, type TelegramPollingFailure } from './telegram-delivery.js';
import type { TelegramSettingsView } from '../shared/telegram.js';
import { MCP_SKILL_TOOL } from '../shared/mcp-skills.js';
import type { Logger } from './log.js';
import { isSteeringInterruption } from './steering.js';
import { TelegramProgress, type TelegramReply } from './telegram-progress.js';
import { TOOL } from './tools.js';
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
type ToolSuspension = Extract<AgentControllerEvent, { type: 'tool_suspended' }>;
interface PendingInteraction {
    owner: string;
    telegramThreadId: string;
    toolCallId: string;
    session: Session;
}
interface PendingQuestion extends PendingInteraction {
    id: string;
    runId?: string;
    options: string[];
    multiple: boolean;
    skillApproval: boolean;
    deliveredMessageId?: number;
}
interface Connection {
    chat: Chat;
    adapter: DeliveryTelegramAdapter;
    lifetime: AbortController;
    jobs: Map<string, () => void>;
    approvals: Map<string, PendingInteraction>;
    questions: Set<PendingQuestion>;
}

const DEFAULTS: Settings = { enabled: false, senderIds: [], workspacePath: '', modeId: 'build' };
const MAX_TASKS = 4;
const POLLING_ERRORS: Record<TelegramPollingFailure, string> = {
    conflict:
        'Telegram polling is blocked by another bot consumer or webhook. Stop the other polling client or use a dedicated bot.',
    authentication: 'Telegram rejected polling credentials or access. Check the saved bot token.',
    'rate-limited': 'Telegram is rate-limiting polling. Retrying automatically.',
    unavailable: 'Telegram polling failed. Check the network connection. Retrying automatically.',
};
const REVIEW_COMMAND = { command: 'review', description: 'Review a pull request, merge request, or diff' };
const BOT_COMMANDS = [{ command: 'new', description: 'Start a fresh agent conversation' }, REVIEW_COMMAND];
const COMMAND_MESSAGE = z.object({
    message_id: z.number().int().positive(),
    date: z.number(),
    chat: z.object({ id: z.number(), type: z.literal('private') }),
});
const TEXT_MESSAGE = COMMAND_MESSAGE.extend({ text: z.string() });
const QUESTION_HEADING = 'The agent is waiting for input.';
const DESKTOP_INPUT_NOTICE =
    'The agent is waiting for input or approval. Open its session in Harness the Power to continue.';
const QUESTION_REFERENCE = /\nQuestion reference: ([a-f0-9-]{36})$/u;
const NUMBERED_ANSWER = /^\d+(?:\s*,\s*\d+)*$/u;
const questionSchema = z.object({
    question: z.string().min(1),
    options: z
        .array(z.object({ label: z.string(), description: z.string().optional(), recommended: z.boolean().optional() }))
        .optional(),
    selectionMode: z.enum(['single_select', 'multi_select']).optional(),
});

function standaloneAnswer(message: Message, owner: string): { messageId: number; content: string } | undefined {
    if (message.replyTo) {
        return undefined;
    }

    const raw = TEXT_MESSAGE.safeParse(message.raw);

    if (!raw.success || String(raw.data.chat.id) !== owner) {
        return undefined;
    }

    const content = raw.data.text.trim();

    return NUMBERED_ANSWER.test(content) ? { messageId: raw.data.message_id, content } : undefined;
}

function watchTask(
    session: Session,
    progress: TelegramProgress,
    finish: () => void,
    approvalCard: (event: ToolApproval) => AdapterPostableMessage,
    showQuestion: (event: ToolSuspension) => boolean,
    closeInteraction: (toolCallId?: string) => void,
): () => void {
    let answer = '';
    let assistantMessageId: string | undefined;
    let waiting = false;
    let ended = false;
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
            closeInteraction();
            tools.clear();
            answer = '';
            assistantMessageId = undefined;
            waiting = false;
            progress.working('Applying the steering message.');

            return;
        }

        if (event.type === 'agent_start' || event.type === 'tool_start') {
            if (event.type === 'tool_start') {
                closeInteraction(event.toolCallId);
                tools.set(event.toolCallId, event.toolName);
            }

            reportActivity('Waiting for the model to respond.');
        } else if (event.type === 'tool_end') {
            closeInteraction(event.toolCallId);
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
            waiting = true;
            progress.pause();
            progress.reply(approvalCard(event));
        } else if (event.type === 'tool_suspension_cancelled') {
            closeInteraction(event.toolCallId);
        } else if (event.type === 'tool_suspended' || (event.type === 'agent_end' && event.reason === 'suspended')) {
            progress.pause();

            if (event.type === 'tool_suspended' && showQuestion(event)) {
                waiting = true;
            } else if (!waiting) {
                waiting = true;
                progress.reply(DESKTOP_INPUT_NOTICE);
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
    #pollingFailure?: TelegramPollingFailure;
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
            status: this.#pollingFailure ? 'error' : this.#status,
            error: this.#pollingFailure ? POLLING_ERRORS[this.#pollingFailure] : this.#error,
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
        this.#pollingFailure = undefined;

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
                (failure) => {
                    if (lifetime.signal.aborted || failure === this.#pollingFailure) {
                        return;
                    }

                    this.#pollingFailure = failure;

                    if (failure) {
                        // A category only, never the Telegram response or token-bearing URL.
                        this.#log.warn('Telegram polling failed', { classification: failure });
                    } else {
                        this.#log.info('Telegram polling recovered');
                    }
                },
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
                questions: new Set(),
            };

            this.#connection = connection;
            const startedAt = Math.floor(Date.now() / 1_000) * 1_000;
            const allowed = new Set(senderIds);
            const botId = botToken.split(':', 1)[0];
            chat.onDirectMessage(async (thread, message, _channel, context) => {
                const owner = message.author.userId;

                if (
                    !allowed.has(owner) ||
                    adapter.decodeThreadId(thread.id).chatId !== owner ||
                    message.author.isBot ||
                    message.metadata.dateSent.getTime() < startedAt
                ) {
                    return;
                }

                // Chat coalesces queued DMs into the last message. Do not silently lose
                // a possible answer, and do not replay skipped messages as new turns.
                for (const skipped of context?.skipped ?? []) {
                    if (
                        skipped.author.userId === owner &&
                        !skipped.author.isBot &&
                        skipped.threadId === thread.id &&
                        skipped.metadata.dateSent.getTime() >= startedAt &&
                        standaloneAnswer(skipped, owner)
                    ) {
                        await this.#deliver(
                            connection,
                            thread.id,
                            'Your numbered answer was skipped while the bot was busy. If it is still pending, resend your answer using Telegram Reply on the original question.',
                            async (reply) => {
                                await adapter.postMessage(thread.id, reply, skipped.id);
                            },
                        );
                    }
                }

                const content = message.text.trim();

                if (content && !connection.lifetime.signal.aborted) {
                    const send: TelegramReply = async (reply) => {
                        await adapter.postMessage(thread.id, reply, message.id);
                    };
                    const target = message.replyTo;

                    if (
                        target?.author.userId === botId &&
                        target.author.isBot &&
                        target.text.startsWith(QUESTION_HEADING)
                    ) {
                        const reference = QUESTION_REFERENCE.exec(target.text)?.[1];
                        await this.#answerQuestion(connection, owner, thread.id, reference, content, send);

                        return;
                    }

                    const numbered = standaloneAnswer(message, owner);

                    if (numbered) {
                        await this.#answerStandaloneQuestion(
                            connection,
                            owner,
                            thread.id,
                            numbered.messageId,
                            numbered.content,
                            send,
                        );

                        return;
                    }

                    await this.#accept(
                        connection,
                        owner,
                        botId,
                        thread.id,
                        content === '/new' ? { kind: 'new' } : { kind: 'message', content },
                        send,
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
            this.#pollingFailure = undefined;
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
            const diagnostic = error instanceof TelegramDeliveryError ? error.diagnostic : undefined;

            if (reason === 'cancelled') {
                return;
            }

            this.#deliveryFailures.push({
                id: randomUUID(),
                threadId,
                message: typeof message === 'string' ? message : JSON.stringify(message),
                reason,
                ...(diagnostic && { diagnostic }),
            });

            // Keep the most recent failures available through the settings API without unbounded growth.
            if (this.#deliveryFailures.length > 20) {
                this.#deliveryFailures.shift();
            }

            this.#log.warn('Telegram reply retained after delivery failure', { classification: reason, ...diagnostic });
        }
    }

    async #answerStandaloneQuestion(
        connection: Connection,
        owner: string,
        threadId: string,
        messageId: number,
        content: string,
        send: TelegramReply,
    ): Promise<void> {
        const post = (message: string) => this.#deliver(connection, threadId, message, send);
        const questions = [...connection.questions].filter(
            (question) => question.owner === owner && question.telegramThreadId === threadId,
        );
        const active = connection.jobs.has(owner);

        if (!questions.length || !active) {
            // A bare number is an answer, not a new model turn after an old
            // question has been answered, cancelled or lost on restart.
            await post(
                active
                    ? 'Finish the current turn before sending another message.'
                    : 'No numbered question is pending. Reply to the question or send a new request with context.',
            );

            return;
        }

        const [question] = questions;
        const state = question.session.displayState.get();

        if (
            questions.length !== 1 ||
            state.pendingSuspensions.size !== 1 ||
            state.pendingApprovals.size > 0 ||
            question.skillApproval ||
            !question.options.length ||
            question.deliveredMessageId === undefined ||
            messageId <= question.deliveredMessageId
        ) {
            await post('Use Telegram Reply on the specific question to answer it.');

            return;
        }

        if (!question.multiple && content.includes(',')) {
            await post('Choose one option number, or reply to the question with a written answer.');

            return;
        }

        await this.#answerQuestion(connection, owner, threadId, question.id, content, send);
    }

    async #answerQuestion(
        connection: Connection,
        owner: string,
        threadId: string,
        reference: string | undefined,
        content: string,
        send: TelegramReply,
    ): Promise<void> {
        const post = (message: string) => this.#deliver(connection, threadId, message, send);
        const question = [...connection.questions].find(
            (candidate) =>
                candidate.owner === owner && candidate.telegramThreadId === threadId && candidate.id === reference,
        );

        if (!question) {
            await post('That question is no longer pending.');

            return;
        }

        let answer: string | string[] = content;
        const numbered = question.multiple ? NUMBERED_ANSWER : /^\d+$/u;

        if (question.skillApproval) {
            const choice = content.trim().toLowerCase();

            if (choice === '1' || choice === 'yes') {
                answer = 'Yes';
            } else if (choice === '2' || choice === 'no') {
                answer = 'No';
            } else {
                await post('Reply with Yes or No, or choose 1 or 2. This approval is still pending.');

                return;
            }
        } else if (question.options.length && numbered.test(content)) {
            const numbers = content.split(',').map(Number);

            if (numbers.some((number) => number < 1 || number > question.options.length)) {
                await post('Choose from the option numbers shown, or reply with a written answer.');

                return;
            }

            const selected = numbers.map((number) => question.options[number - 1]);
            answer = question.multiple ? [...new Set(selected)] : selected[0];
        }

        const { session, toolCallId, runId } = question;
        const claim = session.claimToolSuspension(toolCallId, runId);
        connection.questions.delete(question);

        if (!claim.accepted) {
            await post('That question is no longer pending.');

            return;
        }

        void session
            .respondToToolSuspension({ address: claim.address, resumeData: answer })
            .finally(() => session.releaseToolResponse(claim.claimKey))
            .catch(() => post('Could not resume the agent. Open its session in Harness the Power for details.'));
    }

    async #sendQuestion(
        connection: Connection,
        pending: PendingQuestion,
        prompt: AdapterPostableMessage,
    ): Promise<void> {
        if (!connection.questions.has(pending)) {
            return;
        }

        const send: TelegramReply = async (message) => {
            const sent = await connection.adapter.postMessage(pending.telegramThreadId, message);
            const receipt = COMMAND_MESSAGE.safeParse(sent.raw);

            if (
                receipt.success &&
                String(receipt.data.chat.id) === pending.owner &&
                sent.threadId === pending.telegramThreadId &&
                connection.questions.has(pending)
            ) {
                pending.deliveredMessageId = receipt.data.message_id;
            }
        };

        try {
            await send(prompt);
        } catch (error) {
            if (!(error instanceof TelegramDeliveryError && error.classification === 'ambiguous')) {
                if (connection.questions.delete(pending) && !connection.lifetime.signal.aborted) {
                    await this.#deliver(connection, pending.telegramThreadId, DESKTOP_INPUT_NOTICE, send);
                }

                throw error;
            }

            // Both copies carry the same reference, even when Telegram loses the first response.
            if (connection.questions.has(pending) && !connection.lifetime.signal.aborted) {
                this.#log.info('Retrying Telegram question after unconfirmed delivery');

                try {
                    await send(prompt);
                } catch {
                    // The first copy might still arrive and remain answerable.
                    throw error;
                }
            }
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
        const closeInteraction = (toolCallId?: string) => {
            for (const [id, approval] of connection.approvals) {
                if (approval.owner === owner && (toolCallId === undefined || approval.toolCallId === toolCallId)) {
                    connection.approvals.delete(id);
                }
            }

            for (const question of connection.questions) {
                if (question.owner === owner && (toolCallId === undefined || question.toolCallId === toolCallId)) {
                    connection.questions.delete(question);
                }
            }
        };
        const reset = request.kind === 'new';
        let unsubscribe: (() => void) | undefined;
        const reactionLifetime = new AbortController();
        const finish = () => {
            reactionLifetime.abort();
            progress.pause();
            unsubscribe?.();
            closeInteraction();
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
                    (event) => {
                        const parsed = questionSchema.safeParse(event.suspendPayload);

                        if (
                            (event.toolName !== TOOL.askUser && event.toolName !== MCP_SKILL_TOOL.read) ||
                            !parsed.success
                        ) {
                            return false;
                        }

                        const { question, options = [], selectionMode } = parsed.data;
                        const skillApproval = event.toolName === MCP_SKILL_TOOL.read;
                        const multiple = selectionMode === 'multi_select';
                        const choices = options.map(({ label, description, recommended }, index) => {
                            const title = `${index + 1}. ${label}${recommended ? ' (recommended)' : ''}`;

                            return description ? `${title} — ${description}` : title;
                        });
                        let instruction = 'Reply to this message with your answer.';

                        if (options.length) {
                            instruction = multiple
                                ? 'Reply to this message with option numbers separated by commas, or write your own answer.'
                                : 'Reply to this message with an option number, or write your own answer.';
                        }

                        if (skillApproval) {
                            instruction = 'Reply to this message with Yes or No, or choose 1 or 2.';
                        } else if (options.length) {
                            instruction +=
                                ' You can also send just the option number(s) if this is your only pending question.';
                        }

                        const id = randomUUID();
                        const prompt = [
                            QUESTION_HEADING,
                            question,
                            choices.join('\n'),
                            instruction,
                            `Question reference: ${id}`,
                        ]
                            .filter(Boolean)
                            .join('\n\n');

                        // Keep the question and its reference together in one message.
                        if (prompt.length > 4000) {
                            return false;
                        }

                        const pending: PendingQuestion = {
                            id,
                            owner,
                            telegramThreadId,
                            toolCallId: event.toolCallId,
                            runId: event.runId,
                            session: live,
                            options: options.map(({ label }) => label),
                            multiple,
                            skillApproval,
                        };

                        connection.questions.add(pending);
                        progress.reply(prompt, (message) =>
                            this.#deliver(connection, telegramThreadId, message, (reply) =>
                                this.#sendQuestion(connection, pending, reply),
                            ),
                        );

                        return true;
                    },
                    closeInteraction,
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
