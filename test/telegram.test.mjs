import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { MastraClient } from '@mastra/client-js';
import { startRuntime } from '../dist/runtime/runtime.js';

const fixtureToken = '12345:fixture-token';
const owner = 123;
const secondUser = 125;

async function botApi(t, { reactionError = () => undefined } = {}) {
    const updates = [];
    const sent = [];
    const reactions = [];
    const resumptions = [];
    const polls = [];
    let webhook = '';
    let nextId = 100;
    let webhookDeletes = 0;
    let commands = [{ command: 'help', description: 'Show help' }];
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
        if (method === 'getMe') return reply(bot);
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
            const description = reactionError(input);
            if (description) {
                return response
                    .writeHead(400, { 'Content-Type': 'application/json' })
                    .end(JSON.stringify({ ok: false, error_code: 400, description }));
            }
            return reply(true);
        }
        if (method === 'getUpdates') {
            polls.push(input.offset ?? 0);
            while (updates[0]?.update_id < (input.offset ?? 0)) updates.shift();
            const available = updates.filter((update) => update.update_id >= (input.offset ?? 0));
            if (!available.length) await delay(25);
            return reply(available);
        }
        if (method === 'sendMessage') {
            const messageId = nextId++;
            const message = { ...input, message_id: messageId };
            if (input.text === 'Work resumed.') {
                resumptions.push(message);
            } else {
                sent.push(message);
            }
            return reply({
                message_id: messageId,
                date: Math.floor(Date.now() / 1000),
                from: bot,
                chat: { id: input.chat_id, type: 'private' },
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
        commands: () => commands,
        resumptions,
        polls,
        setWebhook(url) {
            webhook = url;
        },
        webhookDeletes: () => webhookDeletes,
    };
}

function push(bot, id, text, { sender = owner, privateChat = true, date = Math.floor(Date.now() / 1000) } = {}) {
    bot.updates.push({
        update_id: id,
        message: {
            message_id: id,
            text,
            ...(text === '/new' ? { entities: [{ type: 'bot_command', offset: 0, length: 4 }] } : {}),
            date,
            from: { id: sender, is_bot: false, first_name: 'Tester' },
            chat: { id: privateChat ? sender : -123, type: privateChat ? 'private' : 'group' },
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
        await waitFor(() => bot.sent.length === 3, 'scratch shell result');
        assert.match(bot.sent[2].text, /The shell replied[\s\S]*hello from the agent shell/);
        assert.ok(statSync(scratchPath).isDirectory());
        const sessionsUrl = `/htp/sessions?workspace=${encodeURIComponent(scratchPath)}`;
        const initialSessions = (await api(sessionsUrl)).body;
        assert.equal(initialSessions.length, 1);

        await restart();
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
        const previousPolls = bot.polls.length;
        await waitFor(() => bot.polls.length > previousPolls, 'polling after runtime restart');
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
        const previousPolls = bot.polls.length;
        await waitFor(() => bot.polls.length > previousPolls, 'polling after runtime restart');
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

async function steeringTask(t, { content = '[mock:command]', prepareSession } = {}) {
    const bot = await botApi(t);
    const { dataDir, api, runtime } = await harness(t, bot);
    const project = join(dataDir, 'project');
    mkdirSync(project);
    const workspace = await runtime.services.workspaces.open(project);
    assert.equal(
        (await api('/htp/settings/telegram', { ...settings, workspacePath: project, modeId: 'build' })).body.status,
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
    const steer = async (content) => {
        assert.equal(
            (
                await api(
                    `/htp/sessions/${sessions[0].id}/messages`,
                    { workspacePath: project, content, steer: true },
                    'POST',
                )
            ).status,
            200,
        );
    };
    return { bot, live, steer, startup: prepared };
}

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

test('Telegram retains its task when steering a suspended native question', { timeout: 30_000 }, async (t) => {
    const { bot, live, steer } = await steeringTask(t, { content: 'Ask me [mock:ask]' });
    await waitFor(() => live.run.getRunId() === null, 'question run tracker reset');
    assert.ok(live.getCurrentRunId(), 'the parked question still has a subscription run');
    await steer('Replacement for the suspended question [mock:command]');
    await waitFor(() => bot.sent.some((message) => message.reply_markup), 'replacement approval');
    push(bot, 2, 'Must not start a concurrent Telegram job');
    await waitFor(
        () => bot.sent.some((message) => /Finish the current turn/.test(message.text)),
        'retained suspended job slot',
    );
    tap(
        bot,
        3,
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

    push(bot, 4, 'Next task after question steering');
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
