import './helpers/offline-sdk.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { MastraClient } from '@mastra/client-js';
import { ScriptedMockGateway } from '../dist/runtime/mock-model.js';
import { startRuntime } from '../dist/runtime/runtime.js';
import { WorkspaceFilesystem } from '../dist/runtime/workspace-filesystem.js';
import { queuedMessageId } from '../dist/shared/queued-messages.js';

const fixtureToken = '12345:fixture-token';
const owner = 123;
const secondUser = 125;

async function botApi(
    t,
    {
        reactionError = () => undefined,
        sendError = () => undefined,
        beforeSend = () => undefined,
        dropSendResponse = () => false,
        pollError = () => undefined,
        identityError = () => undefined,
        existingCommands = [{ command: 'help', description: 'Show help' }],
    } = {},
) {
    const updates = [];
    const sent = [];
    const reactions = [];
    const cancelledReactions = [];
    const resumptions = [];
    const polls = [];
    let webhook = '';
    let identityAttempts = 0;
    let nextId = 100;
    let webhookDeletes = 0;
    let commands = existingCommands;
    const bot = { id: 12345, is_bot: true, first_name: 'Fixture', username: 'fixture_bot' };
    const server = createServer((request, response) => {
        void handle(request, response).catch(() => response.writeHead(500).end());
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
        server.closeAllConnections();

        return new Promise((resolve) => server.close(resolve));
    });

    async function handle(request, response) {
        const method = request.url.split('/').at(-1);
        const reply = (result) =>
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, result }));

        if (!request.url.startsWith(`/bot${fixtureToken}/`)) {
            return response.writeHead(401).end('{"ok":false}');
        }

        if (method === 'getMe') {
            identityAttempts++;
            const error = identityError();

            if (error) {
                return response
                    .writeHead(error.error_code, { 'Content-Type': 'application/json' })
                    .end(JSON.stringify({ ok: false, ...error }));
            }

            return reply(bot);
        }

        if (method === 'getWebhookInfo') return reply({ url: webhook });

        if (method === 'deleteWebhook') {
            webhookDeletes += 1;

            return reply(true);
        }

        let body = '';
        for await (const chunk of request) body += chunk;
        const input = JSON.parse(body || '{}');
        if (method === 'getMyCommands') return reply(commands);

        if (method === 'setMyCommands') {
            commands = input.commands;

            return reply(true);
        }

        if (method === 'setMessageReaction') {
            reactions.push(input);
            response.once('close', () => {
                if (!response.writableEnded) cancelledReactions.push(input);
            });
            const description = await reactionError(input);

            if (description) {
                return response
                    .writeHead(400, { 'Content-Type': 'application/json' })
                    .end(JSON.stringify({ ok: false, error_code: 400, description }));
            }

            return reply(true);
        }

        if (method === 'getUpdates') {
            polls.push(input.offset ?? 0);
            const error = pollError();

            if (error) {
                return response
                    .writeHead(error.error_code, { 'Content-Type': 'application/json' })
                    .end(JSON.stringify({ ok: false, ...error }));
            }

            while (updates[0]?.update_id < (input.offset ?? 0)) updates.shift();
            const available = updates.filter((update) => update.update_id >= (input.offset ?? 0));
            if (!available.length) await delay(25);

            return reply(available);
        }

        if (method === 'sendMessage') {
            await beforeSend(input);
            const error = sendError(input);

            if (error) {
                return response
                    .writeHead(error.error_code, { 'Content-Type': 'application/json' })
                    .end(JSON.stringify({ ok: false, ...error }));
            }

            const messageId = nextId++;
            const message = { ...input, message_id: messageId };

            if (input.text === 'Work resumed.') {
                resumptions.push(message);
            } else {
                sent.push(message);
            }

            if (dropSendResponse(message)) {
                response.destroy();

                return;
            }

            return reply({
                message_id: messageId,
                date: Math.floor(Date.now() / 1000),
                from: bot,
                chat: { id: Number(input.chat_id), type: 'private' },
                text: input.text,
            });
        }

        if (method === 'answerCallbackQuery' || method === 'sendChatAction') return reply(true);

        return response
            .writeHead(404, { 'Content-Type': 'application/json' })
            .end(JSON.stringify({ ok: false, error_code: 404, description: 'Not Found' }));
    }

    return {
        url: `http://127.0.0.1:${server.address().port}`,
        updates,
        sent,
        reactions,
        cancelledReactions,
        commands: () => commands,
        resumptions,
        polls,
        identityAttempts: () => identityAttempts,
        freshMessageId: () => nextId++,
        setWebhook(url) {
            webhook = url;
        },
        webhookDeletes: () => webhookDeletes,
    };
}

function push(
    bot,
    id,
    text,
    { sender = owner, privateChat = true, date = Math.floor(Date.now() / 1000), replyTo, messageId = id } = {},
) {
    const command = /^\/(?:new|review)(?:@fixture_bot)?(?=\s|$)/u.exec(text)?.[0];
    bot.updates.push({
        update_id: id,
        message: {
            message_id: messageId,
            text,
            ...(command ? { entities: [{ type: 'bot_command', offset: 0, length: command.length }] } : {}),
            date,
            from: { id: sender, is_bot: false, first_name: 'Tester' },
            chat: { id: privateChat ? sender : -123, type: privateChat ? 'private' : 'group' },
            ...(replyTo && {
                reply_to_message: {
                    message_id: replyTo.message_id,
                    text: replyTo.text,
                    date,
                    from: { id: 12345, is_bot: true, first_name: 'Fixture', username: 'fixture_bot' },
                    chat: { id: sender, type: 'private' },
                },
            }),
        },
    });
}

function tap(bot, updateId, card, button, sender = owner) {
    bot.updates.push({
        update_id: updateId,
        callback_query: {
            id: String(updateId),
            from: { id: sender, is_bot: false, first_name: 'Tester' },
            data: card.reply_markup.inline_keyboard.flat()[button].callback_data,
            message: {
                message_id: card.message_id,
                date: Math.floor(Date.now() / 1000),
                chat: { id: Number(card.chat_id), type: 'private' },
            },
        },
    });
}

async function waitFor(predicate, label) {
    for (const start = performance.now(); performance.now() - start < 10_000; await delay(25)) {
        if (predicate()) return;
    }

    assert.fail(`Timed out waiting for ${label}`);
}

async function waitForPollingAfterRestart(bot) {
    const previousPolls = bot.polls.length;
    await waitFor(() => bot.polls.length > previousPolls, 'polling after runtime restart');
}

async function harness(t, bot) {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'htp-telegram-')));
    const environment = process.env;
    process.env = {
        ...environment,
        HTP_MOCK_MODEL: '1',
        COPILOT_HOME: join(dataDir, 'copilot'),
        OLLAMA_HOST: 'http://127.0.0.1:1',
    };
    t.after(() => {
        process.env = environment;
    });
    const options = {
        token: 'local-fixture',
        rendererOrigin: 'http://localhost:5173',
        dataDir,
        telegramApiUrl: bot.url,
        testProviderCatalogEnabled: true,
    };
    let runtime = await startRuntime(options);
    t.after(async () => {
        await runtime.shutdown();
        rmSync(dataDir, { recursive: true, force: true });
    });

    const api = async (path, body, method = body ? 'PUT' : 'GET') => {
        const response = await fetch(`${runtime.url}${path}`, {
            method,
            headers: { Authorization: 'Bearer local-fixture', 'Content-Type': 'application/json' },
            body: body ? JSON.stringify(body) : undefined,
        });

        return { status: response.status, body: await response.json() };
    };
    const restart = async () => {
        await runtime.shutdown();
        runtime = await startRuntime(options);
    };

    return { dataDir, api, runtime, restart };
}

const settings = {
    enabled: true,
    senderIds: [String(owner)],
    workspacePath: '',
    modeId: 'ask',
    botToken: fixtureToken,
};

test(
    'Telegram memory survives restart and /new, with isolation by user and workspace',
    { timeout: 30_000 },
    async (t) => {
        const bot = await botApi(t);
        const { api, dataDir, restart } = await harness(t, bot);
        const endpoint = '/htp/settings/telegram';
        const config = {
            ...settings,
            senderIds: [String(owner), String(secondUser)],
            workspacePath: join(dataDir, 'telegram-scratch'),
            modeId: 'build',
        };

        assert.equal((await api(endpoint, config)).body.status, 'polling');

        const send = async (id, text, sender = owner) => {
            const before = bot.sent.length;
            push(bot, id, text, { sender });
            const response = () =>
                bot.sent
                    .slice(before)
                    .find(
                        (message) =>
                            String(message.chat_id) === String(sender) &&
                            (text === '/new' || message.reply_parameters?.message_id === id),
                    );

            await waitFor(() => response() && bot.polls.some((offset) => offset > id), `reply to ${id}`);

            // The fixture uses Telegram's MarkdownV2 fallback, which escapes punctuation in the model's JSON reply.
            return response().text.replaceAll(/\\([{}])/g, '$1');
        };

        assert.match(await send(1, 'Remember my review preference. [mock:memory-save]'), /Amber orchard/);
        assert.match(await send(2, '[mock:memory-read]', secondUser), /"notes":\s*\{\s*\}/);
        await restart();
        await waitForPollingAfterRestart(bot);
        assert.match(await send(3, '/new'), /New conversation started/);
        assert.match(await send(4, '[mock:memory-read]'), /Amber orchard/);

        assert.equal((await api(endpoint, { ...config, workspacePath: '', modeId: 'ask' })).body.status, 'polling');
        assert.match(await send(5, '[mock:memory-read]'), /"notes":\s*\{\s*\}/);
        assert.equal((await api(endpoint, config)).body.status, 'polling');
        assert.match(await send(6, 'Forget my review preference. [mock:memory-forget]'), /"value":\s*null/);
        assert.match(await send(7, '/new'), /New conversation started/);
        assert.match(await send(8, '[mock:memory-read]'), /"notes":\s*\{\s*\}/);
    },
);

test(
    'Telegram opens Scratch on demand and keeps cross-project context after restart',
    { timeout: 30_000 },
    async (t) => {
        const bot = await botApi(t);
        const { api, dataDir, restart } = await harness(t, bot);
        const endpoint = '/htp/settings/telegram';
        const scratchPath = join(dataDir, 'telegram-scratch');
        assert.equal((await api(endpoint)).body.scratchWorkspacePath, scratchPath);
        assert.equal((await api(endpoint, { ...settings, workspacePath: scratchPath, modeId: 'build' })).status, 200);

        push(bot, 1, 'First project marker: blue orchard. Start with https://github.com/example/first/pull/1');
        await waitFor(() => bot.sent.length === 1, 'initial scratch reply');
        push(bot, 2, 'Use the shell for this PR [mock:command]');
        await waitFor(() => bot.sent.length === 2, 'scratch shell approval');
        assert.match(bot.sent[1].text, /requires approval/);
        assert.equal(bot.sent[1].reply_markup.inline_keyboard.flat()[0].text, 'Approve once');
        tap(bot, 3, bot.sent[1], 0);
        await waitFor(() => bot.sent.length === 3 && bot.polls.some((offset) => offset > 3), 'scratch shell result');
        assert.match(bot.sent[2].text, /The shell replied[\s\S]*hello from the agent shell/);
        assert.ok(statSync(scratchPath).isDirectory());
        const sessionsUrl = `/htp/sessions?workspace=${encodeURIComponent(scratchPath)}`;
        const initialSessions = (await api(sessionsUrl)).body;
        assert.equal(initialSessions.length, 1);

        await restart();
        await waitForPollingAfterRestart(bot);
        push(bot, 4, 'Now check https://github.com/example/second/pull/2. [mock:prompt] "blue orchard"');
        await waitFor(() => bot.sent.length === 4, 'scratch follow-up after restart');
        assert.deepEqual(
            (await api(sessionsUrl)).body.map(({ id }) => id),
            [initialSessions[0].id],
        );
        assert.match(bot.sent[3].text, /"blue orchard": present/);
        assert.equal((await api('/htp/sessions')).body.length, 0);
    },
);

test('Scratch workspace setup reports a blocked directory and can be retried', { timeout: 20_000 }, async (t) => {
    const bot = await botApi(t);
    const { api, dataDir } = await harness(t, bot);
    const endpoint = '/htp/settings/telegram/scratch-workspace';
    const scratchPath = join(dataDir, 'telegram-scratch');
    writeFileSync(scratchPath, 'existing file');
    const blocked = await api(endpoint, undefined, 'POST');
    assert.equal(blocked.status, 503);
    assert.match(blocked.body.error, /Could not open the Telegram scratch workspace/);
    rmSync(scratchPath);

    const opened = await api(endpoint, undefined, 'POST');
    assert.equal(opened.status, 200);
    assert.ok(statSync(scratchPath).isDirectory());
    assert.ok(opened.body.some((mode) => mode.id === 'build'));
});

test(
    'allowed users keep separate conversations across restart and /new resets only the sender',
    { timeout: 35_000 },
    async (t) => {
        const bot = await botApi(t);
        const { api, restart } = await harness(t, bot);
        const enabled = await api('/htp/settings/telegram', {
            ...settings,
            senderIds: [String(owner), String(secondUser), String(owner)],
        });

        assert.deepEqual(enabled.body.senderIds, [String(owner), String(secondUser)]);

        const send = async (id, text, sender = owner) => {
            const count = bot.sent.length;
            push(bot, id, text, { sender });
            await waitFor(() => bot.sent.length > count && bot.polls.some((offset) => offset > id), `reply to ${id}`);

            return bot.sent.at(-1).text;
        };

        await send(1, 'Private fixture phrase: blue orchard.');
        assert.match(await send(2, '[mock:prompt] "blue orchard"', secondUser), /"blue orchard": absent/);
        await send(3, 'Private fixture phrase: green valley.', secondUser);
        await restart();
        await waitForPollingAfterRestart(bot);
        assert.match(await send(4, '[mock:prompt] "blue orchard"'), /"blue orchard": present/);
        assert.match(await send(5, '/new'), /New conversation started/);
        assert.match(await send(6, '[mock:prompt] "blue orchard"'), /"blue orchard": absent/);
        assert.match(await send(7, '[mock:prompt] "green valley"', secondUser), /"green valley": present/);
        assert.equal((await api('/htp/sessions')).body.length, 3);
    },
);

test(
    'only the originating user can approve or deny a particular tool call in Telegram',
    { timeout: 30_000 },
    async (t) => {
        const bot = await botApi(t);
        const { dataDir, api, runtime } = await harness(t, bot);
        const project = join(dataDir, 'project');
        mkdirSync(project);
        const workspace = await runtime.services.workspaces.open(project);
        const enabled = await api('/htp/settings/telegram', {
            ...settings,
            senderIds: [String(owner), String(secondUser)],
            workspacePath: project,
            modeId: 'build',
        });

        assert.equal(enabled.body.status, 'polling');
        push(bot, 1, 'Run the scripted command [mock:command]');
        await waitFor(() => bot.sent.length === 1, 'approval buttons');
        const firstCard = bot.sent[0];
        assert.match(firstCard.text, /hello from the agent shell/);
        assert.deepEqual(
            firstCard.reply_markup.inline_keyboard.flat().map((button) => button.text),
            ['Approve once', 'Deny'],
        );
        const sessions = (await api(`/htp/sessions?workspace=${encodeURIComponent(project)}`)).body;
        const live = await workspace.built.controller.getSession(sessions[0].id);
        tap(bot, 2, firstCard, 0, secondUser);
        await waitFor(() => bot.polls.some((offset) => offset > 2), 'foreign tap acknowledgement');
        assert.equal(live.displayState.get().pendingApprovals.size, 1);
        assert.equal(bot.sent.length, 1);
        assert.equal(bot.resumptions.length, 0);

        tap(bot, 3, firstCard, 0);
        await waitFor(() => bot.sent.length === 2, 'reply after Telegram approval');
        assert.match(bot.sent[1].text, /The shell replied[\s\S]*hello from the agent shell/);
        assert.equal(bot.resumptions.length, 1);
        assert.equal(bot.resumptions[0].reply_parameters.message_id, 1);
        assert.ok(firstCard.message_id < bot.resumptions[0].message_id);
        assert.ok(bot.resumptions[0].message_id < bot.sent[1].message_id);
        const denied = [];
        t.after(
            live.subscribe((event) => {
                if (event.type === 'tool_end' && event.denied) denied.push(event.toolCallId);
            }),
        );
        push(bot, 4, 'Run the scripted command again [mock:command]');
        await waitFor(() => bot.sent.length === 3, 'next approval card');
        tap(bot, 5, firstCard, 0);
        await waitFor(() => bot.polls.some((offset) => offset > 5), 'stale tap acknowledgement');
        assert.equal(live.displayState.get().pendingApprovals.size, 1);
        const [secondCallId] = live.displayState.get().pendingApprovals.keys();
        tap(bot, 6, bot.sent[2], 1);
        await waitFor(() => denied.includes(secondCallId) && bot.sent.length === 4, 'denied tool call and reply');
        assert.equal(live.displayState.get().pendingApprovals.size, 0);
    },
);

test(
    'enabled Telegram settings restore polling and the selected mode after restart',
    { timeout: 25_000 },
    async (t) => {
        const bot = await botApi(t);
        const { api, restart, dataDir } = await harness(t, bot);
        const endpoint = '/htp/settings/telegram';
        writeFileSync(
            join(dataDir, 'telegram.json'),
            JSON.stringify({ ...settings, senderIds: undefined, senderId: String(owner) }),
            { mode: 0o600 },
        );
        await restart();
        const restored = (await api(endpoint)).body;
        assert.equal(restored.enabled, true);
        assert.deepEqual(restored.senderIds, [String(owner)]);
        assert.equal(restored.tokenConfigured, true);
        await waitForPollingAfterRestart(bot);
        push(bot, 1, 'Message after restart.');
        await waitFor(() => bot.sent.length > 0, 'reply after runtime restart');
        assert.match(bot.sent[0].text, /Message after restart/);
        assert.equal((await api('/htp/sessions')).body[0].modeId, 'ask');
    },
);

test(
    'Telegram /new uses the current default permission preset for the new conversation',
    { timeout: 25_000 },
    async (t) => {
        const bot = await botApi(t);
        const { dataDir, api, runtime } = await harness(t, bot);
        const project = join(dataDir, 'project');
        mkdirSync(project);
        const workspace = await runtime.services.workspaces.open(project);
        const enabled = await api('/htp/settings/telegram', { ...settings, workspacePath: project, modeId: 'build' });
        assert.equal(enabled.body.status, 'polling');
        push(bot, 1, 'Run the scripted command [mock:command]');
        await waitFor(() => bot.sent.length > 0, 'Telegram approval notice');
        assert.match(bot.sent[0].text, /requires approval/i);

        const sessions = (await api(`/htp/sessions?workspace=${encodeURIComponent(project)}`)).body;
        assert.equal(sessions.length, 1);
        const live = await workspace.built.controller.getSession(sessions[0].id);
        const [approval] = live.displayState.get().pendingApprovals.values();
        assert.equal(approval.toolName, 'execute_command');
        const client = new MastraClient({ baseUrl: runtime.url, headers: { Authorization: 'Bearer local-fixture' } });
        const sessionClient = client.getAgentController(workspace.controllerId).session(sessions[0].id);
        assert.equal((await sessionClient.approveTool(approval.toolCallId, true)).ok, true);
        await waitFor(() => bot.sent.length > 1, 'reply after approval');
        assert.match(bot.sent.at(-1).text, /hello from the agent shell/);
        assert.equal(bot.sent.at(-1).reply_parameters.message_id, 1);

        assert.equal(
            (await api('/htp/settings', { permissionPreset: 'allow-all' })).body.permissionPreset,
            'allow-all',
        );
        push(bot, 2, '/new');
        await waitFor(
            () => bot.sent.some(({ text }) => /New conversation started/.test(text)),
            'new Telegram conversation',
        );
        push(bot, 3, 'Run without an approval prompt [mock:command]');
        await waitFor(
            () => bot.sent.some((message) => message.reply_parameters?.message_id === 3),
            'new conversation reply',
        );
        const reply = bot.sent.find((message) => message.reply_parameters?.message_id === 3);
        assert.doesNotMatch(reply.text, /requires approval/i);
        assert.match(reply.text, /hello from the agent shell/);
    },
);

test(
    'Telegram accepts only fresh owner DMs and returns the normal session reply to the originating message',
    { timeout: 25_000 },
    async (t) => {
        const bot = await botApi(t);
        const { dataDir, api } = await harness(t, bot);
        const endpoint = '/htp/settings/telegram';
        assert.equal((await api(endpoint)).body.status, 'off');

        push(bot, 1, 'Old message', { date: 1 });
        const enabled = await api(endpoint, settings);
        assert.equal(enabled.body.status, 'polling', JSON.stringify(enabled.body));
        assert.deepEqual(bot.commands(), [
            { command: 'help', description: 'Show help' },
            { command: 'new', description: 'Start a fresh agent conversation' },
            { command: 'review', description: 'Review a pull request, merge request, or diff' },
        ]);
        assert.equal(enabled.body.tokenConfigured, true);
        assert.equal('botToken' in enabled.body, false);
        if (process.platform !== 'win32') assert.equal(statSync(join(dataDir, 'telegram.json')).mode & 0o777, 0o600);

        push(bot, 2, 'Wrong sender', { sender: 124 });
        push(bot, 3, 'Group message', { privateChat: false });
        push(bot, 4, 'Hello from Telegram.');
        await waitFor(
            () => bot.sent.length > 0 && bot.polls.some((offset) => offset >= 5),
            'reply and update acknowledgement',
        );
        assert.equal(bot.sent.length, 1);
        assert.deepEqual(bot.reactions, [
            { chat_id: String(owner), message_id: 4, reaction: [{ type: 'emoji', emoji: '👀' }] },
        ]);
        assert.match(bot.sent[0].text, /Hello from Telegram/i);
        assert.equal(bot.sent[0].reply_parameters.message_id, 4);
        assert.equal(String(bot.sent[0].chat_id), String(owner));
        const sessions = (await api('/htp/sessions')).body;
        assert.equal(sessions.length, 1);
        assert.equal(sessions[0].modeId, 'ask');

        const disabled = await api(endpoint, { ...settings, enabled: false, botToken: undefined });
        assert.equal(disabled.body.status, 'off');
        assert.equal(disabled.body.tokenConfigured, true);
        const cleared = await api(endpoint, { ...settings, enabled: false, botToken: '' });
        assert.equal(cleared.body.tokenConfigured, false);
    },
);

test(
    'Telegram follow-ups stay in the latest Review session until /new returns to the configured mode',
    { timeout: 30_000 },
    async (t) => {
        const resolveModel = ScriptedMockGateway.prototype.resolveLanguageModel;
        const streams = new Map();
        t.mock.method(ScriptedMockGateway.prototype, 'resolveLanguageModel', async function (...args) {
            const model = await resolveModel.apply(this, args);
            if (!streams.has(model)) streams.set(model, t.mock.method(model, 'doStream'));

            return model;
        });
        const existingCommands = [
            { command: 'help', description: 'Show help' },
            { command: 'new', description: 'Existing new command description' },
        ];
        const bot = await botApi(t, {
            existingCommands: [
                ...existingCommands,
                { command: 'review', description: 'Review a GitHub PR or diff in a fresh session' },
            ],
        });
        const { api, restart } = await harness(t, bot);
        const endpoint = '/htp/settings/telegram';
        assert.equal((await api(endpoint, settings)).body.status, 'polling');
        assert.deepEqual(bot.commands(), [
            ...existingCommands,
            { command: 'review', description: 'Review a pull request, merge request, or diff' },
        ]);

        const sessions = async () => (await api('/htp/sessions')).body;
        push(bot, 1, 'Default conversation spruce');
        await waitFor(() => bot.sent.length === 1, 'Ask reply');
        const [regular] = await sessions();
        assert.equal(regular.modeId, 'ask');

        const reviewIds = new Set();
        const payloads = ['/new', 'Review conversation cedar\n  indented context\n+added line'];

        for (const [index, payload] of payloads.entries()) {
            push(bot, index + 2, `/review@fixture_bot\n${payload}`);
            await waitFor(() => bot.sent.length === index + 2, 'Review reply');
            assert.match(bot.sent.at(-1).text, /You said/);
            const reviews = (await sessions()).filter((session) => session.modeId === 'review');
            assert.equal(reviews.length, index + 1);
            const created = reviews.find((session) => !reviewIds.has(session.id));
            assert.ok(created, 'each invocation creates a distinct Review session');
            reviewIds.add(created.id);
            const userText = [...streams.values()]
                .flatMap((stream) => stream.mock.calls.flatMap(({ arguments: [input] }) => input.prompt))
                .filter((message) => message.role === 'user')
                .flatMap(({ content }) => (typeof content === 'string' ? [content] : content.map((part) => part.text)));

            assert.ok(userText.includes(payload), 'the model receives the original payload without the command');
        }

        await restart();
        const retry = 'Please try again [mock:prompt] "Review conversation cedar" "Default conversation spruce"';
        push(bot, 4, retry);
        await waitFor(() => bot.sent.length === 4, 'Review follow-up reply');
        assert.match(bot.sent[3].text, /"Review conversation cedar": present/);
        assert.match(bot.sent[3].text, /"Default conversation spruce": absent/);
        assert.equal((await api(endpoint)).body.modeId, 'ask');
        assert.deepEqual(
            (await sessions()).filter((session) => session.modeId === 'ask').map((session) => session.id),
            [regular.id],
        );

        push(bot, 5, '/new');
        await waitFor(() => bot.sent.length === 5, 'new configured conversation');
        assert.match(bot.sent[4].text, /New conversation started/);
        push(bot, 6, retry);
        await waitFor(() => bot.sent.length === 6, 'configured mode follow-up');
        assert.match(bot.sent[5].text, /"Review conversation cedar": absent/);
        assert.match(bot.sent[5].text, /"Default conversation spruce": absent/);
        assert.equal((await sessions()).filter((session) => session.modeId === 'ask').length, 2);
    },
);

test('Telegram retains the routed conversation until /new', { timeout: 30_000 }, async (t) => {
    const bot = await botApi(t);
    const { api, runtime } = await harness(t, bot);
    process.env.OPENAI_API_KEY = 'fixture-key';
    let classifications = 0;
    const originalFetch = fetch;
    t.mock.method(globalThis, 'fetch', (input, init) => {
        const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;

        if (url !== 'https://api.openai.com/v1/decisions') {
            return originalFetch(input, init);
        }

        ++classifications;
        const question = JSON.parse(init.body).questions[0];

        return Promise.resolve(
            globalThis.Response.json({
                model: 'gpt-6-luna',
                answers: [
                    {
                        name: question.name,
                        type: 'choice',
                        choice: 'ask',
                        probabilities: question.choices.map(({ value }) => ({
                            value,
                            probability: Number(value === 'ask'),
                        })),
                    },
                ],
                usage: { input_tokens: 4, output_tokens: 2 },
            }),
        );
    });
    assert.equal((await api('/htp/settings', { agentRouterClassifierModelId: 'openai/gpt-6-luna' })).status, 200);
    assert.equal((await api('/htp/settings/telegram', { ...settings, modeId: 'agent-router' })).body.status, 'polling');

    const send = async (id, text, reply) => {
        push(bot, id, text);
        await waitFor(() => bot.sent.some((message) => message.text.includes(reply)), reply);
    };
    const sessions = async () => (await api('/htp/sessions?all=1')).body;
    await send(1, 'First routed Telegram question', 'First routed Telegram question');
    const [first] = await sessions();
    assert.equal(first.modeId, 'ask');
    await send(
        2,
        'Follow up [mock:prompt] "First routed Telegram question"',
        '"First routed Telegram question": present',
    );
    assert.deepEqual(
        (await sessions()).map(({ id }) => id),
        [first.id],
    );
    assert.equal(classifications, 1);

    const workspace = first.workspacePath
        ? runtime.services.workspaces.find(first.workspacePath)
        : runtime.services.workspaces.quick();
    const live = await workspace.built.controller.getSession(first.id);
    await live.mode.switch({ modeId: 'build' });
    await send(3, 'Message after the manual mode change', 'Message after the manual mode change');
    assert.deepEqual(
        (await sessions()).map(({ id, modeId }) => ({ id, modeId })),
        [{ id: first.id, modeId: 'build' }],
    );
    assert.equal(classifications, 1);

    await send(4, '/new', 'New conversation started');
    await send(5, 'Question after Telegram reset', 'Question after Telegram reset');
    assert.equal((await sessions()).length, 2);
    assert.equal(classifications, 2);
});

test('Telegram /review requires content in a fresh authorized private message', { timeout: 20_000 }, async (t) => {
    const bot = await botApi(t);
    const { api } = await harness(t, bot);
    push(bot, 1, '/review Old patch', { date: 1 });
    assert.equal((await api('/htp/settings/telegram', settings)).body.status, 'polling');
    push(bot, 2, '/review Unauthorized patch', { sender: secondUser });
    push(bot, 3, '/review Group patch', { privateChat: false });
    push(bot, 4, '/review \n  ');
    await waitFor(() => bot.polls.some((offset) => offset > 4) && bot.sent.length > 0, 'empty Review usage reply');

    assert.equal(bot.sent.length, 1);
    assert.match(bot.sent[0].text, /Send \/review followed by a pull request or merge request link/);
    assert.deepEqual(bot.reactions, []);
    assert.deepEqual((await api('/htp/sessions')).body, []);
});

test('Telegram Review runs workspace commands after confirmation', { timeout: 25_000 }, async (t) => {
    const bot = await botApi(t);
    const { api } = await harness(t, bot);
    const endpoint = '/htp/settings/telegram';
    const { scratchWorkspacePath } = (await api(endpoint)).body;
    assert.equal((await api('/htp/settings', { permissionPreset: 'manual' })).body.permissionPreset, 'manual');
    assert.equal((await api(endpoint, { ...settings, workspacePath: scratchWorkspacePath })).body.status, 'polling');

    push(bot, 1, '/review https://git.example.test/team/project/-/merge_requests/42 [mock:command]');
    await waitFor(() => bot.sent.length === 1, 'command approval for the Review session');
    assert.deepEqual(bot.reactions, [
        { chat_id: String(owner), message_id: 1, reaction: [{ type: 'emoji', emoji: '👀' }] },
    ]);
    assert.match(bot.sent[0].text, /execute\\_command requires approval/);
    const sessions = (await api(`/htp/sessions?workspace=${encodeURIComponent(scratchWorkspacePath)}`)).body;
    assert.deepEqual(
        sessions.map(({ modeId }) => modeId),
        ['review'],
    );
    tap(bot, 2, bot.sent[0], 0);
    await waitFor(() => bot.sent.length === 2, 'output from the approved Review command');
    assert.match(bot.sent[1].text, /The shell replied[\s\S]*hello from the agent shell/);
});

test(
    'Telegram falls back when reactions fail and still replies to the message and follow-up',
    { timeout: 20_000 },
    async (t) => {
        const bot = await botApi(t, {
            reactionError: ({ message_id, reaction }) => {
                if (message_id === 1) return 'Reaction unavailable';

                return reaction[0].emoji === '👀' ? 'Bad Request: REACTION_INVALID' : undefined;
            },
        });
        const { api } = await harness(t, bot);
        const result = await api('/htp/settings/telegram', settings);
        assert.equal(result.body.status, 'polling');

        push(bot, 1, 'Show the scripted review [mock:markdown-review]');
        await waitFor(() => bot.sent.length === 2, 'fallback acknowledgement and formatted review reply');
        assert.equal(bot.reactions[0].message_id, 1);
        assert.match(bot.sent[0].text, /Received.*Working on it/);
        assert.equal(bot.sent[0].reply_parameters.message_id, 1);
        const reply = bot.sent[1];
        assert.equal(reply.parse_mode, 'MarkdownV2');
        assert.equal(
            reply.text,
            '*Approved* [PR \\#42](https://github.com/example/project/pull/42#pullrequestreview-100) and added `[Status] Has Feedback`\\.\n\n' +
                'Left a [comment](https://github.com/example/project/pull/42#discussion_r200) about `--app=`\\.',
        );
        assert.equal(reply.reply_parameters.message_id, 1);

        push(bot, 2, 'Follow up on that review.');
        await waitFor(
            () => bot.sent.length === 3 && bot.reactions.length === 3,
            'follow-up reply and fallback reaction',
        );
        assert.deepEqual(
            bot.reactions.slice(1).map(({ message_id, reaction }) => [message_id, reaction[0].emoji]),
            [
                [2, '👀'],
                [2, '👍'],
            ],
        );
        assert.equal(bot.sent[2].reply_parameters.message_id, 2);
    },
);

async function steeringTask(
    t,
    { content = '[mock:command]', prepareSession, botOptions, senderIds = settings.senderIds } = {},
) {
    const bot = await botApi(t, botOptions);
    const { dataDir, api, runtime, restart } = await harness(t, bot);
    const project = join(dataDir, 'project');
    mkdirSync(project);
    const workspace = await runtime.services.workspaces.open(project);
    assert.equal(
        (await api('/htp/settings/telegram', { ...settings, senderIds, workspacePath: project, modeId: 'build' })).body
            .status,
        'polling',
    );
    let prepared;

    if (prepareSession) {
        const controller = workspace.built.controller;
        const createSession = controller.createSession;
        t.mock.method(controller, 'createSession', async function (...args) {
            const session = await createSession.apply(this, args);
            prepared ??= prepareSession(session);

            return session;
        });
    }

    push(bot, 1, content);

    if (prepareSession) {
        await waitFor(() => prepared, 'prepared initial session');
        await prepared.entered;
    } else {
        await waitFor(
            () => bot.sent.some((message) => message.reply_markup || /waiting for input/.test(message.text)),
            'initial approval or question',
        );
    }

    const sessions = (await api(`/htp/sessions?workspace=${encodeURIComponent(project)}`)).body;
    const live = await workspace.built.controller.getSession(sessions[0].id);
    const dispatch = (content, options) =>
        api(`/htp/sessions/${sessions[0].id}/messages`, { workspacePath: project, content, ...options }, 'POST');
    const steer = async (content) => {
        assert.equal((await dispatch(content, { steer: true })).status, 200);
    };

    return { bot, live, steer, dispatch, restart, startup: prepared, workspace };
}

test(
    'Telegram delivers the replacement answer when a queued message steers its task',
    { timeout: 30_000 },
    async (t) => {
        const { bot, dispatch } = await steeringTask(t);
        const id = queuedMessageId();
        const content = 'Queued steering replacement';
        assert.equal((await dispatch(content, { queue: true, queuedMessageId: id })).status, 200);
        assert.equal((await dispatch(content, { steer: true, queuedMessageId: id })).status, 200);
        await waitFor(() => bot.sent.some((message) => message.text.includes(content)), 'queued replacement answer');
        assert.equal(
            bot.sent.some((message) => /ended early/.test(message.text)),
            false,
        );
        assert.equal(bot.sent.filter((message) => message.text.includes(content)).length, 1);
        assert.equal(bot.sent.find((message) => message.text.includes(content)).reply_parameters.message_id, 1);
    },
);

test('Telegram releases its task when the queued steering replacement is rejected', { timeout: 30_000 }, async (t) => {
    const { bot, live, dispatch } = await steeringTask(t);
    const id = queuedMessageId();
    const content = 'Rejected queued steering replacement';
    assert.equal((await dispatch(content, { queue: true, queuedMessageId: id })).status, 200);

    // Reject only replacement admission, after the real SDK has delivered the interrupted run's terminal event.
    const ended = Promise.withResolvers();
    const unsubscribe = live.subscribe((event) => {
        if (event.type === 'agent_end' && event.reason === 'aborted') {
            ended.resolve();
        }
    });

    t.after(unsubscribe);
    const sendSignal = t.mock.method(live, 'sendSignal', () => ({
        accepted: ended.promise.then(() => {
            throw new Error('Fixture rejected the replacement signal');
        }),
    }));

    assert.equal((await dispatch(content, { steer: true, queuedMessageId: id })).status, 409);
    sendSignal.mock.restore();
    await waitFor(() => bot.sent.some((message) => /ended early/.test(message.text)), 'replacement failure notice');
    assert.equal(bot.sent.filter((message) => /ended early/.test(message.text)).length, 1);
    push(bot, 2, 'Task after rejected queued steering');
    await waitFor(
        () => bot.sent.some((message) => /Task after rejected queued steering/.test(message.text)),
        'released job slot',
    );
});

test(
    'Telegram retains its task across repeated steering and delivers the replacement answer once',
    { timeout: 30_000 },
    async (t) => {
        const { bot, live, steer } = await steeringTask(t);
        const cards = () => bot.sent.filter((message) => message.reply_markup);
        const firstCard = cards()[0];
        await steer('First redirect [mock:command]');
        await waitFor(() => cards().length === 2, 'first replacement approval');
        await steer('Second redirect [mock:command]');
        await waitFor(() => cards().length === 3, 'second replacement approval');
        assert.equal(
            bot.sent.some((message) => /ended early/.test(message.text)),
            false,
        );

        push(bot, 2, 'Must not start a concurrent Telegram job');
        await waitFor(
            () => bot.sent.some((message) => /Finish the current turn/.test(message.text)),
            'retained job reservation',
        );
        tap(bot, 3, firstCard, 0);
        await waitFor(() => bot.polls.some((offset) => offset > 3), 'stale approval acknowledged');
        assert.equal(live.displayState.get().pendingApprovals.size, 1);
        tap(bot, 4, cards()[2], 0);
        await waitFor(
            () => bot.sent.some((message) => /The shell replied/.test(message.text)),
            'replacement final answer',
        );
        assert.equal(bot.sent.filter((message) => /The shell replied/.test(message.text)).length, 1);
        assert.equal(
            bot.sent.some((message) => /ended early/.test(message.text)),
            false,
        );
        assert.equal(bot.sent.find((message) => /The shell replied/.test(message.text)).reply_parameters.message_id, 1);

        push(bot, 5, 'The next task is accepted');
        await waitFor(
            () => bot.sent.some((message) => /The next task is accepted/.test(message.text)),
            'released job slot',
        );
    },
);

function pauseReplacementStartup(t, live, method = 'steer') {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const dispatches = [];
    const buildStreamOptions = live.machinery.buildStreamOptions;
    const sdkDispatch = live[method];
    let paused = false;

    // Gate only SDK startup scheduling, preserving its real abort-generation checks.
    t.mock.method(live.machinery, 'buildStreamOptions', async function (...args) {
        if (!paused) {
            paused = true;
            entered.resolve();
            await release.promise;
        }

        return buildStreamOptions.apply(this, args);
    });
    t.mock.method(live, method, function (input) {
        const dispatch = sdkDispatch.call(this, input);
        dispatches.push(dispatch);

        return dispatch;
    });
    t.after(() => release.resolve());

    return { entered: entered.promise, release: () => release.resolve(), dispatches };
}

test('Telegram retains its task when steering supersedes initial startup', { timeout: 30_000 }, async (t) => {
    const { bot, steer, startup } = await steeringTask(t, {
        prepareSession: (live) => pauseReplacementStartup(t, live, 'sendMessage'),
    });

    await steer('Replacement for the initial startup [mock:command]');
    await waitFor(() => bot.sent.some((message) => message.reply_markup), 'replacement approval');
    startup.release();
    await assert.rejects(startup.dispatches[0], { code: 'SESSION_STARTUP_CANCELLED' });

    push(bot, 2, 'Must not start a concurrent Telegram job');
    await waitFor(
        () => bot.sent.some((message) => /Finish the current turn/.test(message.text)),
        'retained initial job slot',
    );
    tap(
        bot,
        3,
        bot.sent.find((message) => message.reply_markup),
        0,
    );
    await waitFor(() => bot.sent.some((message) => /The shell replied/.test(message.text)), 'replacement answer');
    assert.equal(bot.sent.filter((message) => /The shell replied/.test(message.text)).length, 1);
    assert.equal(bot.sent.find((message) => /The shell replied/.test(message.text)).reply_parameters.message_id, 1);
    assert.equal(
        bot.sent.some((message) => /ended early/.test(message.text)),
        false,
    );

    push(bot, 4, 'Next task after initial steering');
    await waitFor(
        () => bot.sent.some((message) => /Next task after initial steering/.test(message.text)),
        'released initial job',
    );
});

test('Telegram reports cancellation during unsuperseded initial startup', { timeout: 30_000 }, async (t) => {
    const { bot, live, startup } = await steeringTask(t, {
        prepareSession: (session) => pauseReplacementStartup(t, session, 'sendMessage'),
    });

    await live.abort();
    startup.release();
    await assert.rejects(startup.dispatches[0], { code: 'SESSION_STARTUP_CANCELLED' });
    await waitFor(() => bot.sent.some((message) => /ended early/.test(message.text)), 'initial cancellation notice');
    assert.equal(bot.sent.filter((message) => /ended early/.test(message.text)).length, 1);
    push(bot, 2, 'Next task after initial cancellation');
    await waitFor(
        () => bot.sent.some((message) => /Next task after initial cancellation/.test(message.text)),
        'released cancelled initial job',
    );
});

test(
    'Telegram resumes a native question from a standalone numbered answer, not a new turn',
    { timeout: 30_000 },
    async (t) => {
        const { bot, live } = await steeringTask(t, { content: 'Ask me [mock:ask]' });
        const question = bot.sent.find((message) => /waiting for input/u.test(message.text));

        push(bot, 2, '2', { messageId: question.message_id - 1 });
        await waitFor(
            () => bot.sent.some((message) => /Use Telegram Reply on the specific question/u.test(message.text)),
            'stale answer guidance',
        );
        assert.equal(live.displayState.get().pendingSuspensions.size, 1);

        push(bot, 3, 'An unrelated message', { messageId: bot.freshMessageId() });
        await waitFor(
            () => bot.sent.some((message) => /Finish the current turn/u.test(message.text)),
            'busy message rejection',
        );
        assert.equal(live.displayState.get().pendingSuspensions.size, 1);

        push(bot, 4, '1, 2', { messageId: bot.freshMessageId() });
        await waitFor(
            () => bot.sent.some((message) => /Choose one option number/u.test(message.text)),
            'single choice guidance',
        );

        const beforeInvalid = bot.sent.length;
        push(bot, 5, '3', { messageId: bot.freshMessageId() });
        await waitFor(() => bot.sent.length > beforeInvalid, 'standalone option feedback');
        assert.match(bot.sent.at(-1).text, /Choose from the option numbers shown/u);
        assert.equal(live.displayState.get().pendingSuspensions.size, 1);

        // Two messages in one update batch must consume the question only once.
        push(bot, 6, '2', { messageId: bot.freshMessageId() });
        push(bot, 7, '1', { messageId: bot.freshMessageId() });
        await waitFor(() => bot.sent.some((message) => /You chose .*Magenta/u.test(message.text)), 'standalone answer');
        await waitFor(
            () =>
                bot.sent
                    .slice(beforeInvalid + 1)
                    .some((message) => /Finish the current turn|No numbered question is pending/u.test(message.text)),
            'duplicate answer rejected',
        );

        const lateId = bot.freshMessageId();
        push(bot, 8, '2', { messageId: lateId });
        await waitFor(
            () =>
                bot.sent.some(
                    (message) =>
                        message.reply_parameters?.message_id === lateId &&
                        /No numbered question is pending/u.test(message.text),
                ),
            'late standalone answer rejected without a new turn',
        );
        assert.equal(bot.sent.filter((message) => /You chose/u.test(message.text)).length, 1);
        assert.equal(bot.reactions.length, 1, 'only the task, not numbered replies, gets a new-turn reaction');
    },
);

test('Telegram warns about a numbered answer skipped in a poll batch', { timeout: 30_000 }, async (t) => {
    const feedbackEntered = Promise.withResolvers();
    const feedbackRelease = Promise.withResolvers();
    t.after(() => feedbackRelease.resolve());
    const { bot, live } = await steeringTask(t, {
        content: 'Ask me [mock:ask]',
        botOptions: {
            beforeSend: async (message) => {
                if (/Choose from the option numbers shown/u.test(message.text)) {
                    feedbackEntered.resolve();
                    await feedbackRelease.promise;
                }
            },
        },
    });
    const invalidId = bot.freshMessageId();
    const skippedId = bot.freshMessageId();
    push(bot, 2, '3', { messageId: invalidId });
    push(bot, 3, '2', { messageId: skippedId });
    const unrelatedId = bot.freshMessageId();
    push(bot, 4, 'Unrelated message', { messageId: unrelatedId });
    await feedbackEntered.promise;
    await delay(100);
    feedbackRelease.resolve();
    await waitFor(
        () =>
            bot.sent.some(
                (message) => message.reply_parameters?.message_id === skippedId && /resend.*Reply/iu.test(message.text),
            ),
        'retry guidance for skipped answer',
    );
    await waitFor(
        () =>
            bot.sent.some(
                (message) =>
                    message.reply_parameters?.message_id === unrelatedId &&
                    /Finish the current turn/u.test(message.text),
            ),
        'later unrelated message rejected while the question is parked',
    );
    assert.equal(live.displayState.get().pendingSuspensions.size, 1);
    assert.equal(bot.reactions.length, 1, 'queued messages did not start a new turn');
    const question = bot.sent.find((message) => /waiting for input/u.test(message.text));
    push(bot, 5, '2', { messageId: bot.freshMessageId(), replyTo: question });
    await waitFor(() => bot.sent.some((message) => /You chose .*Magenta/u.test(message.text)), 'retried answer');
});

test('Telegram does not consume a numbered question from a media caption', { timeout: 30_000 }, async (t) => {
    const { bot, live } = await steeringTask(t, { content: 'Ask me [mock:ask]' });
    push(bot, 2, '2', { messageId: bot.freshMessageId() });
    const media = bot.updates.at(-1).message;
    delete media.text;
    media.caption = '2';
    media.photo = [{ file_id: 'fixture-photo', file_unique_id: 'fixture-unique', width: 64, height: 64 }];
    await waitFor(
        () => bot.sent.some((message) => /Finish the current turn|You chose/u.test(message.text)),
        'caption reply',
    );
    assert.equal(live.displayState.get().pendingSuspensions.size, 1, 'caption did not answer the question');
    push(bot, 3, '1', { messageId: bot.freshMessageId() });
    await waitFor(() => bot.sent.some((message) => /You chose .*Cyan/u.test(message.text)), 'ordinary text answer');
});

test(
    'Telegram accepts a standalone multi-select answer and rejects invalid indices',
    { timeout: 30_000 },
    async (t) => {
        const { bot, live } = await steeringTask(t, { content: 'Ask me [mock:ask-multi]' });
        push(bot, 2, '1, 3', { messageId: bot.freshMessageId() });
        await waitFor(
            () => bot.sent.some((message) => /Choose from the option numbers shown/u.test(message.text)),
            'multi option range',
        );
        assert.equal(live.displayState.get().pendingSuspensions.size, 1);
        push(bot, 3, '2, 1, 2', { messageId: bot.freshMessageId() });
        await waitFor(
            () => bot.sent.some((message) => /You chose .*Magenta, Cyan/u.test(message.text)),
            'multi answer',
        );
    },
);

test(
    'Telegram never binds a standalone answer to another allowed sender’s question',
    { timeout: 30_000 },
    async (t) => {
        const { bot, live, workspace } = await steeringTask(t, {
            content: 'Ask me [mock:ask]',
            senderIds: [String(owner), String(secondUser)],
        });

        push(bot, 2, 'Ask me too [mock:ask]', { sender: secondUser, messageId: bot.freshMessageId() });
        await waitFor(
            () =>
                bot.sent.some(
                    (message) =>
                        String(message.chat_id) === String(secondUser) && /waiting for input/u.test(message.text),
                ),
            'second sender question',
        );
        const [thread] = await workspace.built.controller.queryThreads({
            resourceId: workspace.resourceId,
            metadata: { telegramConversation: `12345:${secondUser}:build` },
        });
        const other = await workspace.built.controller.getSession(thread.id);
        assert.equal(live.displayState.get().pendingSuspensions.size, 1);
        assert.equal(other.displayState.get().pendingSuspensions.size, 1);

        push(bot, 3, '2', { sender: secondUser, messageId: bot.freshMessageId() });
        await waitFor(
            () =>
                bot.sent.some(
                    (message) =>
                        String(message.chat_id) === String(secondUser) && /You chose .*Magenta/u.test(message.text),
                ),
            'second sender resumes own question',
        );
        assert.equal(live.displayState.get().pendingSuspensions.size, 1);
        assert.equal(other.displayState.get().pendingSuspensions.size, 0);
        push(bot, 4, '1', { messageId: bot.freshMessageId() });
        await waitFor(
            () =>
                bot.sent.some(
                    (message) => String(message.chat_id) === String(owner) && /You chose .*Cyan/u.test(message.text),
                ),
            'first sender resumes own question',
        );
        assert.equal(live.displayState.get().pendingSuspensions.size, 0);
    },
);

test('Telegram requires explicit Reply when more than one question is offered', { timeout: 30_000 }, async (t) => {
    const { bot, live } = await steeringTask(t, {
        content: 'Ask me [mock:ask]',
        prepareSession: (session) => {
            const subscribe = session.subscribe.bind(session);
            // Keep the real parked question, but expose another concurrent question event to the connector.
            t.mock.method(session, 'subscribe', (listener) =>
                subscribe((event) => {
                    listener(event);

                    if (event.type === 'tool_suspended') {
                        listener({
                            ...event,
                            toolCallId: 'second-question-fixture',
                            suspendPayload: {
                                question: 'Which other color?',
                                options: [{ label: 'Orange' }, { label: 'Green' }],
                            },
                        });
                    }
                }),
            );

            return { entered: Promise.resolve() };
        },
    });

    await waitFor(() => bot.sent.some((message) => /Which other color/u.test(message.text)), 'second question');
    const first = bot.sent.find((message) => /Which accent should/u.test(message.text));
    push(bot, 2, '2', { messageId: bot.freshMessageId() });
    await waitFor(
        () => bot.sent.some((message) => /Use Telegram Reply on the specific question/u.test(message.text)),
        'ambiguous answer guidance',
    );
    assert.equal(live.displayState.get().pendingSuspensions.size, 1);
    push(bot, 3, '2', { replyTo: first, messageId: bot.freshMessageId() });
    await waitFor(
        () => bot.sent.some((message) => /You chose .*Magenta/u.test(message.text)),
        'explicit reply resumes the first question',
    );
});

test('Telegram requires explicit Reply for a prompt without confirmed delivery', { timeout: 30_000 }, async (t) => {
    const { bot, live } = await steeringTask(t, {
        content: 'Ask me [mock:ask]',
        botOptions: { dropSendResponse: (message) => /Which accent should/u.test(message.text) },
    });
    const question = bot.sent.find((message) => /Which accent should/u.test(message.text));
    push(bot, 2, '2', { messageId: bot.freshMessageId() });
    await waitFor(
        () => bot.sent.some((message) => /Use Telegram Reply on the specific question/u.test(message.text)),
        'unconfirmed prompt guidance',
    );
    assert.equal(live.displayState.get().pendingSuspensions.size, 1);
    push(bot, 3, '2', { replyTo: question, messageId: bot.freshMessageId() });
    await waitFor(
        () => bot.sent.some((message) => /You chose .*Magenta/u.test(message.text)),
        'explicit reply is still safe',
    );
});

test('Telegram requires explicit Reply for freeform questions', { timeout: 30_000 }, async (t) => {
    const { bot, live } = await steeringTask(t, { content: 'Ask me [mock:ask-text]' });
    const question = bot.sent.find((message) => /Which accent should/u.test(message.text));
    push(bot, 2, '2', { messageId: bot.freshMessageId() });
    await waitFor(
        () => bot.sent.some((message) => /Use Telegram Reply on the specific question/u.test(message.text)),
        'freeform question guidance',
    );
    assert.equal(live.displayState.get().pendingSuspensions.size, 1);
    push(bot, 3, 'Warm amber', { replyTo: question, messageId: bot.freshMessageId() });
    await waitFor(
        () => bot.sent.some((message) => /You chose .*Warm amber/u.test(message.text)),
        'explicit written answer',
    );
});

test(
    'Telegram does not turn an old numbered answer into a new request after restart',
    { timeout: 30_000 },
    async (t) => {
        const { bot, restart } = await steeringTask(t, { content: 'Ask me [mock:ask]' });
        const question = bot.sent.find((message) => /Which accent should/u.test(message.text));
        await restart();
        await waitForPollingAfterRestart(bot);

        push(bot, 2, '2', { messageId: bot.freshMessageId() });
        await waitFor(
            () => bot.sent.some((message) => /No numbered question is pending/u.test(message.text)),
            'standalone answer rejected after restart',
        );
        push(bot, 3, '2', { replyTo: question, messageId: bot.freshMessageId() });
        await waitFor(
            () => bot.sent.some((message) => /question is no longer pending/u.test(message.text)),
            'old explicit reply rejected',
        );
        assert.equal(bot.reactions.length, 1);
        assert.equal(
            bot.sent.some((message) => /You chose/u.test(message.text)),
            false,
        );
    },
);

test('Telegram resumes a native question with the selected option', { timeout: 30_000 }, async (t) => {
    const { bot } = await steeringTask(t, { content: 'Ask me [mock:ask]' });
    const question = bot.sent.find((message) => /waiting for input/.test(message.text));
    assert.match(question.text, /Which accent should the mock theme use\?/u);
    assert.match(question.text, /2\. Magenta/u);

    push(bot, 2, '3', { replyTo: question });
    await waitFor(
        () => bot.sent.some((message) => /Choose from the option numbers shown/.test(message.text)),
        'invalid option feedback',
    );
    push(bot, 3, '2', { replyTo: question });
    await waitFor(() => bot.sent.some((message) => /You chose .*Magenta/.test(message.text)), 'resumed answer');

    push(bot, 4, '2', { replyTo: question });
    await waitFor(
        () => bot.sent.some((message) => /question is no longer pending/.test(message.text)),
        'duplicate answer rejection',
    );
    assert.equal(bot.sent.filter((message) => /You chose/.test(message.text)).length, 1);
});

for (const decision of ['yes', 'no']) {
    test(
        `Telegram validates skill approval replies before resuming with ${decision}`,
        { timeout: 30_000 },
        async (t) => {
            const { bot } = await steeringTask(t, {
                content: 'Ask me [mock:ask]',
                prepareSession: (session) => {
                    const subscribe = session.subscribe.bind(session);
                    // Keep the real parked run and Telegram reply path while supplying a skill approval prompt.
                    t.mock.method(session, 'subscribe', (listener) =>
                        subscribe((event) =>
                            listener(
                                event.type === 'tool_suspended'
                                    ? {
                                          ...event,
                                          toolName: 'mcp_skill_read',
                                          suspendPayload: {
                                              question: 'Use the MCP skill?',
                                              options: [{ label: 'Yes' }, { label: 'No' }],
                                          },
                                      }
                                    : event,
                            ),
                        ),
                    );

                    return { entered: Promise.resolve() };
                },
            });
            const prompt = () => bot.sent.find((message) => message.text.includes('Use the MCP skill?'));
            await waitFor(prompt, 'skill approval prompt');
            const question = prompt();
            assert.ok(question);
            push(bot, 2, '1', { messageId: bot.freshMessageId() });
            await waitFor(
                () => bot.sent.some((message) => /Use Telegram Reply on the specific question/u.test(message.text)),
                'standalone number cannot grant skill approval',
            );
            push(bot, 3, 'maybe', { replyTo: question });
            await waitFor(
                () => bot.sent.some((message) => message.text.includes('approval is still pending')),
                'invalid decision feedback',
            );
            push(bot, 4, decision, { replyTo: question });
            const expected = decision === 'yes' ? /You chose .*Yes/u : /You chose .*No/u;
            await waitFor(
                () => bot.sent.some((message) => expected.test(message.text)),
                'canonical decision received by the agent',
            );
        },
    );
}

test('Telegram sends a desktop handoff when a question prompt is rejected', { timeout: 30_000 }, async (t) => {
    const { bot, live } = await steeringTask(t, {
        content: '[mock:ask]',
        botOptions: {
            sendError: (message) =>
                /Which accent should the mock theme use/u.test(message.text)
                    ? { error_code: 400, description: 'Bad Request: rejected question prompt' }
                    : undefined,
        },
    });

    assert.ok(
        bot.sent.some((message) => /waiting for input.*Open its session in Harness the Power/u.test(message.text)),
    );
    assert.equal(live.displayState.get().pendingSuspensions.size, 1);
});

test(
    'Telegram retries a question whose send response was lost and accepts either copy once',
    { timeout: 30_000 },
    async (t) => {
        let dropped = false;
        const { bot } = await steeringTask(t, {
            content: '[mock:ask]',
            botOptions: {
                dropSendResponse: (message) => {
                    if (dropped || !/Which accent should the mock theme use/u.test(message.text)) {
                        return false;
                    }

                    dropped = true;

                    return true;
                },
            },
        });
        const copies = () => bot.sent.filter((message) => /Which accent should the mock theme use/u.test(message.text));
        await waitFor(() => copies().length === 2, 'question retried after missing send acknowledgment');
        const [original, retry] = copies();
        assert.equal(original.text, retry.text);

        push(bot, 2, '2', { replyTo: original });
        await waitFor(
            () => bot.sent.some((message) => /You chose .*Magenta/u.test(message.text)),
            'answer to original copy',
        );
        push(bot, 3, '1', { replyTo: retry });
        await waitFor(
            () => bot.sent.some((message) => /question is no longer pending/u.test(message.text)),
            'duplicate answer rejected',
        );
        assert.equal(bot.sent.filter((message) => /You chose/u.test(message.text)).length, 1);
    },
);

for (const { scenario, reply, expected, instruction } of [
    {
        scenario: 'ask-text',
        reply: 'Warm amber',
        expected: /You chose .*Warm amber/u,
        instruction: /with your answer/u,
    },
    {
        scenario: 'ask-multi',
        reply: '2, 1',
        expected: /You chose .*Magenta, Cyan/u,
        instruction: /numbers separated by commas/u,
    },
]) {
    test(`Telegram resumes a native question for ${scenario}`, { timeout: 30_000 }, async (t) => {
        const { bot } = await steeringTask(t, { content: `Ask me [mock:${scenario}]` });
        const question = bot.sent.find((message) => /Which accent should the mock theme use/.test(message.text));
        assert.ok(question, 'Telegram delivered the question');
        assert.match(question.text, instruction);
        push(bot, 2, reply, { replyTo: question });
        await waitFor(() => bot.sent.some((message) => expected.test(message.text)), 'resumed answer');
    });
}

test('Telegram retains its task when steering a suspended native question', { timeout: 30_000 }, async (t) => {
    const { bot, live, steer } = await steeringTask(t, { content: 'Ask me [mock:ask]' });
    const question = bot.sent.find((message) => /waiting for input/.test(message.text));
    await waitFor(() => live.run.getRunId() === null, 'question run tracker reset');
    assert.ok(live.getCurrentRunId(), 'the parked question still has a subscription run');
    await steer('Replacement for the suspended question [mock:command]');
    await waitFor(() => bot.sent.some((message) => message.reply_markup), 'replacement approval');
    push(bot, 2, 'Cyan', { replyTo: question });
    await waitFor(
        () => bot.sent.some((message) => /question is no longer pending/.test(message.text)),
        'steered question rejects its old reply',
    );
    push(bot, 3, 'Must not start a concurrent Telegram job');
    await waitFor(
        () => bot.sent.some((message) => /Finish the current turn/.test(message.text)),
        'retained suspended job slot',
    );
    tap(
        bot,
        4,
        bot.sent.find((message) => message.reply_markup),
        0,
    );
    await waitFor(
        () => bot.sent.some((message) => /The shell replied/.test(message.text)),
        'question replacement answer',
    );
    assert.equal(bot.sent.filter((message) => /The shell replied/.test(message.text)).length, 1);
    assert.equal(
        bot.sent.some((message) => /ended early/.test(message.text)),
        false,
    );

    push(bot, 5, 'Next task after question steering');
    await waitFor(
        () => bot.sent.some((message) => /Next task after question steering/.test(message.text)),
        'released suspended job',
    );
});

test(
    'Telegram retains its task when steering supersedes a pending replacement startup',
    { timeout: 30_000 },
    async (t) => {
        const { bot, live, steer } = await steeringTask(t);
        const startup = pauseReplacementStartup(t, live);
        await steer('Superseded redirect [mock:command]');
        await startup.entered;
        await steer('Latest redirect [mock:command]');
        await waitFor(
            () => bot.sent.filter((message) => message.reply_markup).length === 2,
            'latest replacement approval',
        );
        startup.release();
        await assert.rejects(startup.dispatches[0], { code: 'SESSION_STARTUP_CANCELLED' });

        push(bot, 2, 'Must not start a concurrent Telegram job');
        await waitFor(
            () => bot.sent.some((message) => /Finish the current turn/.test(message.text)),
            'retained job slot',
        );
        tap(bot, 3, bot.sent.filter((message) => message.reply_markup)[1], 0);
        await waitFor(
            () => bot.sent.some((message) => /The shell replied/.test(message.text)),
            'latest replacement answer',
        );
        assert.equal(bot.sent.filter((message) => /The shell replied/.test(message.text)).length, 1);
        assert.equal(
            bot.sent.some((message) => /ended early/.test(message.text)),
            false,
        );

        push(bot, 4, 'Next task after rapid steering');
        await waitFor(
            () => bot.sent.some((message) => /Next task after rapid steering/.test(message.text)),
            'released job',
        );
    },
);

test('Telegram reports cancellation during an unsuperseded replacement startup', { timeout: 30_000 }, async (t) => {
    const { bot, live, steer } = await steeringTask(t);
    const startup = pauseReplacementStartup(t, live);
    await steer('Cancel this pending redirect [mock:command]');
    await startup.entered;
    await live.abort();
    startup.release();
    await assert.rejects(startup.dispatches[0], { code: 'SESSION_STARTUP_CANCELLED' });
    await waitFor(() => bot.sent.some((message) => /ended early/.test(message.text)), 'startup cancellation notice');
    assert.equal(bot.sent.filter((message) => /ended early/.test(message.text)).length, 1);

    push(bot, 2, 'Next task after startup cancellation');
    await waitFor(
        () => bot.sent.some((message) => /Next task after startup cancellation/.test(message.text)),
        'released cancelled job',
    );
});

test('Telegram reports lease loss during steering and releases its job', { timeout: 30_000 }, async (t) => {
    const { bot, live, steer } = await steeringTask(t);
    // Inject the unavailable lease-loss cause, retaining the real SDK terminal delivery.
    const unsubscribe = live.onBeforeAgentEnd((event) => {
        if (event.reason === 'aborted') {
            event.abortReason = 'thread-lease-lost';
        }
    });

    t.after(unsubscribe);
    await steer('Redirect interrupted by lease loss [mock:command]');
    await waitFor(() => bot.sent.some((message) => /ended early/.test(message.text)), 'lease-loss notice');
    assert.equal(bot.sent.filter((message) => /ended early/.test(message.text)).length, 1);
    unsubscribe();
    await live.abort();

    push(bot, 2, 'Next task after lease loss');
    await waitFor(
        () => bot.sent.some((message) => /Next task after lease loss/.test(message.text)),
        'released lease-loss job',
    );
});

for (const ending of ['cancel', 'error', 'replacement startup failure']) {
    test(`Telegram reports ${ending} after steering and releases its job`, { timeout: 30_000 }, async (t) => {
        const { bot, live, steer } = await steeringTask(t);

        if (ending === 'replacement startup failure') {
            // Inject only the SDK dispatch failure; retain real abort and watcher lifecycles.
            t.mock.method(live, 'steer', async () => {
                await live.abort();

                throw new Error('Fixture replacement dispatch failed');
            });
            await steer('Cannot start this replacement');
        } else {
            await steer('Redirect to another approval [mock:command]');
            await waitFor(
                () => bot.sent.filter((message) => message.reply_markup).length === 2,
                'replacement approval',
            );

            if (ending === 'cancel') {
                await live.abort();
            } else {
                live.emit({ type: 'error', error: new Error('Fixture terminal error') });
                await live.abort();
            }
        }

        await waitFor(() => bot.sent.some((message) => /ended early/.test(message.text)), 'terminal failure notice');
        assert.equal(bot.sent.filter((message) => /ended early/.test(message.text)).length, 1);
        push(bot, 2, 'A new task after the terminal failure');
        await waitFor(
            () => bot.sent.some((message) => /A new task after the terminal failure/.test(message.text)),
            'released failed job',
        );
    });
}

test('Telegram cancels an in-flight acknowledgement when its job finishes', { timeout: 20_000 }, async (t) => {
    const lateReaction = Promise.withResolvers();
    t.after(() => lateReaction.resolve('Bad Request: REACTION_INVALID'));
    const bot = await botApi(t, {
        reactionError: ({ message_id }) => (message_id === 1 ? lateReaction.promise : undefined),
    });
    const { api } = await harness(t, bot);
    assert.equal((await api('/htp/settings/telegram', settings)).body.status, 'polling');

    push(bot, 1, 'Complete before the acknowledgement.');
    await waitFor(
        () =>
            bot.sent.length === 1 &&
            bot.cancelledReactions.length > 0 &&
            bot.cancelledReactions.length === bot.reactions.length,
        'reply and reaction cancellation',
    );
    // A slow run may hit the request timeout and retry before the first job finishes.
    const firstJobAttempts = bot.reactions.length;
    lateReaction.resolve('Bad Request: REACTION_INVALID');
    push(bot, 2, 'Start a fresh job.');
    await waitFor(() => bot.sent.length === 2, 'fresh job reply');

    assert.deepEqual(
        bot.reactions.slice(firstJobAttempts).map(({ message_id }) => message_id),
        [2],
    );
    assert.deepEqual(
        bot.sent.map(({ reply_parameters }) => reply_parameters.message_id),
        [1, 2],
    );
});

test('Telegram retains a rejected generated reply without rerunning the model', { timeout: 20_000 }, async (t) => {
    let attempts = 0;
    const bot = await botApi(t, {
        sendError: () => {
            attempts += 1;

            return { error_code: 403, description: 'Forbidden' };
        },
    });
    const { api } = await harness(t, bot);
    const endpoint = '/htp/settings/telegram';
    assert.equal((await api(endpoint, settings)).body.status, 'polling');
    push(bot, 1, 'Retain this answer.');
    let failures = [];
    await waitFor(() => bot.polls.some((offset) => offset > 1), 'processed update');

    for (const start = performance.now(); performance.now() - start < 10_000; await delay(25)) {
        failures = (await api(endpoint)).body.deliveryFailures;
        if (failures.length) break;
    }

    assert.equal(failures.length, 1);
    assert.match(failures[0].message, /Retain this answer/);
    assert.equal(failures[0].reason, 'permanent');
    assert.equal(attempts, 1);
    assert.deepEqual(bot.sent, []);
    const sessions = (await api('/htp/sessions')).body;
    assert.equal(sessions.length, 1);
});

test(
    'Telegram retains rate-limited generated replies when the provider delay exceeds the budget',
    { timeout: 20_000 },
    async (t) => {
        let attempts = 0;
        const bot = await botApi(t, {
            sendError: () => {
                attempts++;

                return { error_code: 429, description: 'Synthetic rate limit', parameters: { retry_after: 31 } };
            },
        });
        const { api } = await harness(t, bot);
        const endpoint = '/htp/settings/telegram';
        assert.equal((await api(endpoint, settings)).body.status, 'polling');
        push(bot, 1, 'Retain rate-limited response.');
        let failures = [];

        for (const start = performance.now(); performance.now() - start < 10_000; await delay(25)) {
            failures = (await api(endpoint)).body.deliveryFailures;
            if (failures.length) break;
        }

        assert.equal(failures.length, 1);
        assert.equal(failures[0].reason, 'exhausted');
        assert.deepEqual(failures[0].diagnostic, { reason: 'rate-limited', retryAfterSeconds: 31 });
        assert.match(failures[0].message, /Retain rate-limited response/);
        assert.equal(attempts, 1);
        assert.equal(bot.sent.length, 0);
        assert.equal((await api('/htp/sessions')).body.length, 1);
    },
);

test(
    'Telegram retains accepted reply with dropped HTTP response and does not replay it',
    { timeout: 20_000 },
    async (t) => {
        const bot = await botApi(t, { dropSendResponse: () => true });
        const { api } = await harness(t, bot);
        const endpoint = '/htp/settings/telegram';
        assert.equal((await api(endpoint, settings)).body.status, 'polling');
        push(bot, 1, 'Retain an unconfirmed reply.');
        let failures = [];

        for (const start = performance.now(); performance.now() - start < 10_000; await delay(25)) {
            failures = (await api(endpoint)).body.deliveryFailures;
            if (failures.length) break;
        }

        assert.equal(failures.length, 1);
        assert.equal(failures[0].reason, 'ambiguous');
        assert.ok(
            ['socket', 'connection-reset'].includes(failures[0].diagnostic?.reason),
            JSON.stringify(failures[0].diagnostic),
        );
        assert.match(failures[0].message, /Retain an unconfirmed reply/);
        assert.equal(bot.sent.length, 1);
        assert.equal((await api('/htp/sessions')).body.length, 1);
    },
);

test(
    'Telegram retries the generated reply without calling the model or writing the file again',
    { timeout: 20_000 },
    async (t) => {
        const resolveModel = ScriptedMockGateway.prototype.resolveLanguageModel;
        const streams = new Map();
        t.mock.method(ScriptedMockGateway.prototype, 'resolveLanguageModel', async function (...args) {
            const model = await resolveModel.apply(this, args);
            if (!streams.has(model)) streams.set(model, t.mock.method(model, 'doStream'));

            return model;
        });
        const write = t.mock.method(WorkspaceFilesystem.prototype, 'writeFile');
        const attempts = [];
        const bot = await botApi(t, {
            sendError: (input) => {
                attempts.push(input);

                return attempts.length === 1 ? { error_code: 503, description: 'Temporarily unavailable' } : undefined;
            },
        });
        const { api, dataDir, runtime } = await harness(t, bot);
        const project = join(dataDir, 'project');
        mkdirSync(project);
        await runtime.services.workspaces.open(project);
        const endpoint = '/htp/settings/telegram';
        const configured = await api(endpoint, { ...settings, workspacePath: project, modeId: 'build' });
        assert.equal(configured.body.status, 'polling');

        push(bot, 1, 'Write a note [mock:write]');
        await waitFor(() => bot.sent.length > 0, 'generated reply after transient failure');
        assert.equal(attempts.length, 2);
        assert.deepEqual(attempts[0], attempts[1]);
        assert.match(bot.sent[0].text, /Created .*mock-note\.md/);
        assert.equal(
            readFileSync(join(project, 'mock-note.md'), 'utf8'),
            '# Mock note\n\nWritten by the scripted mock model.\n',
        );
        assert.equal(write.mock.calls.filter(({ arguments: [path] }) => basename(path) === 'mock-note.md').length, 1);
        assert.equal(
            [...streams.values()].reduce((count, stream) => count + stream.mock.callCount(), 0),
            2,
        );
        assert.deepEqual((await api(endpoint)).body.deliveryFailures, []);
    },
);

test(
    'Telegram rejects an empty allowlist and leaves an existing bot webhook in place',
    { timeout: 20_000 },
    async (t) => {
        const bot = await botApi(t);
        bot.setWebhook('https://example.invalid/existing-webhook');
        const { api } = await harness(t, bot);
        const endpoint = '/htp/settings/telegram';
        assert.equal((await api(endpoint, { ...settings, senderIds: [] })).status, 400);
        assert.equal((await api(endpoint)).body.enabled, false);

        const result = await api(endpoint, settings);
        assert.equal(result.body.status, 'error');
        assert.match(result.body.error, /webhook/);
        assert.equal(bot.webhookDeletes(), 0);
        assert.deepEqual(bot.polls, []);
    },
);

test(
    'Telegram exposes a polling conflict and recovers the same bot without a settings change',
    { timeout: 20_000 },
    async (t) => {
        let conflict = true;
        const bot = await botApi(t, {
            pollError: () =>
                conflict
                    ? {
                          error_code: 409,
                          description:
                              'Conflict: terminated by other getUpdates request; synthetic-token-do-not-disclose',
                      }
                    : undefined,
        });
        const { api, runtime } = await harness(t, bot);
        const endpoint = '/htp/settings/telegram';
        assert.equal((await api(endpoint, settings)).status, 200);
        push(bot, 1, 'A request during the polling conflict');
        await waitFor(() => bot.polls.length >= 2, 'repeated polling conflict');
        const failed = (await api(endpoint)).body;
        assert.deepEqual(bot.reactions, []);
        assert.deepEqual(bot.sent, []);
        assert.equal((await api('/htp/sessions')).body.length, 0);
        assert.equal(failed.status, 'error');
        assert.match(failed.error, /polling.*another.*webhook/i);
        assert.equal(JSON.stringify(failed).includes('synthetic-token-do-not-disclose'), false);
        assert.equal(JSON.stringify(failed).includes(fixtureToken), false);
        assert.equal(bot.webhookDeletes(), 0);

        conflict = false;
        await waitFor(
            () => bot.sent.some((message) => /A request during the polling conflict/.test(message.text)),
            'reply after polling recovers',
        );
        assert.ok(bot.reactions.some((reaction) => reaction.message_id === 1));
        assert.equal(runtime.services.telegram.view().status, 'polling');
        assert.equal(runtime.services.telegram.view().error, undefined);
        assert.equal((await api('/htp/sessions')).body.length, 1);
    },
);

test('Telegram surfaces a bot identity rejection on persisted-settings startup', { timeout: 20_000 }, async (t) => {
    let tokenRejected = false;
    const bot = await botApi(t, {
        identityError: () =>
            tokenRejected
                ? {
                      error_code: 401,
                      description: 'Unauthorized synthetic-secret-do-not-disclose',
                  }
                : undefined,
    });
    const { api, restart } = await harness(t, bot);
    const endpoint = '/htp/settings/telegram';
    assert.equal((await api(endpoint, settings)).body.status, 'polling');
    await waitFor(() => bot.polls.length > 0, 'initial poll');
    const previousIdentityAttempts = bot.identityAttempts();

    tokenRejected = true;
    await restart();
    const previousPolls = bot.polls.length;
    await waitFor(() => bot.identityAttempts() >= previousIdentityAttempts + 2, 'identity rejection after restart');
    const failed = (await api(endpoint)).body;
    assert.equal(failed.enabled, true);
    assert.equal(failed.tokenConfigured, true);
    assert.equal(failed.status, 'error');
    assert.match(failed.error, /credentials or access/);
    assert.equal(JSON.stringify(failed).includes('synthetic-secret-do-not-disclose'), false);
    assert.equal(JSON.stringify(failed).includes(fixtureToken), false);
    assert.equal(bot.polls.length, previousPolls);

    tokenRejected = false;
    await waitFor(() => bot.polls.length > previousPolls, 'automatic identity recovery');
    push(bot, 1, 'Hello after identity recovery');
    await waitFor(
        () => bot.sent.some((message) => /Hello after identity recovery/.test(message.text)),
        'reply after identity recovery',
    );
    assert.equal((await api(endpoint)).body.status, 'polling');
    assert.equal((await api(endpoint)).body.error, undefined);
    assert.ok(bot.reactions.some((reaction) => reaction.message_id === 1));
});
