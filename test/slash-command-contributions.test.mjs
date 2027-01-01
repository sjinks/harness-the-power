import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

const server = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
});

after(() => server.close());
const { collectSlashCommands, parseSlashCommand, discoverSlashCommands, slashCommandRefusal } =
    await server.ssrLoadModule('/src/renderer/plugins/slash-commands.ts');
const { SESSION_COMMANDS, runSessionCommand } = await server.ssrLoadModule('/src/renderer/lib/session-commands.ts');
const { AppController } = await server.ssrLoadModule('/src/renderer/state/controller.ts');

const action = {
    kind: 'host-action',
    id: '/factory:review',
    detail: 'Example review',
    icon: 'flag',
    progress: 'Reviewing…',
    scope: 'session',
    arguments: 'text',
    duringRun: false,
    blockDuringSessionAction: true,
    run: async (context, args) => context.push(args),
};
const plugin = { id: 'fixture.factory', commands: [action] };

test('compose an ordered, immutable command registry without running contributions; parse names and preserve unknown text', async () => {
    const commands = collectSlashCommands([plugin, { id: 'fixture.other', commands: [{ ...action, id: '/other' }] }]);
    assert.deepEqual(
        commands.map(({ id, pluginId }) => [id, pluginId]),
        [
            ['/factory:review', 'fixture.factory'],
            ['/other', 'fixture.other'],
        ],
    );
    assert.ok(Object.isFrozen(commands));
    assert.ok(Object.isFrozen(commands[0]));
    const parsed = parseSlashCommand(commands, '  /FACTORY:REVIEW  issue 42  ');
    assert.equal(parsed.command, commands[0]);
    assert.equal(parsed.args, 'issue 42');
    const status = { hasSession: true, running: false };
    assert.deepEqual(discoverSlashCommands(commands, status), commands);
    assert.equal(slashCommandRefusal(parsed.command, status, parsed.args), undefined);
    const invoked = [];
    await parsed.command.run(invoked, parsed.args);
    assert.deepEqual(invoked, ['issue 42']);
    assert.equal(parseSlashCommand(commands, '/other:unknown argument'), undefined);
    assert.equal(parseSlashCommand(commands, 'use /factory:review'), undefined);
    assert.equal(parseSlashCommand(commands, '/factory:review-extra'), undefined);
});

test('reject duplicate public command IDs, including reserved core actions, and malformed contributions before executing anything', () => {
    const never = async () => assert.fail('registration must not execute actions');
    const valid = { ...action, run: never };
    assert.throws(() => collectSlashCommands([plugin, plugin]), /Duplicate slash command plugin ID/);
    assert.throws(
        () => collectSlashCommands([plugin, { id: 'fixture.other', commands: [valid] }]),
        /Duplicate slash command \/factory:review/,
    );
    const context = SESSION_COMMANDS.find(({ id }) => id === '/context');
    assert.throws(
        () =>
            collectSlashCommands([
                { id: context.pluginId, commands: [context] },
                { id: 'fixture.collision', commands: [{ ...valid, id: '/context' }] },
            ]),
        /Duplicate slash command \/context/,
    );

    for (const id of ['factory', 'Fixture.factory', 'fixture..factory', 'fixture/factory']) {
        assert.throws(() => collectSlashCommands([{ id, commands: [valid] }]), /Invalid slash command plugin/);
    }

    for (const malformed of [null, { id: 'fixture.bad', commands: null }, { id: 'fixture.bad', commands: [null] }]) {
        assert.throws(() => collectSlashCommands([malformed]), /Invalid slash command/);
    }

    for (const invalid of [
        { id: '/FACTORY' },
        { id: '/factory:' },
        { id: '/factory review' },
        { kind: 'shell' },
        { detail: ' ' },
        { icon: '' },
        { progress: '' },
        { scope: 'project' },
        { arguments: 'shell' },
        { duringRun: 'yes' },
        { blockDuringSessionAction: null },
        { discover: true },
        { refusal: 'no' },
        { run: undefined },
    ]) {
        assert.throws(
            () => collectSlashCommands([{ ...plugin, commands: [{ ...valid, ...invalid }] }]),
            /Invalid slash command in plugin fixture.factory/,
        );
    }
});

test('built-in metadata preserves welcome, active-turn, argument, and Daybreak visibility rules', () => {
    const status = { hasSession: true, running: false, modelId: 'openai/gpt-6-sol' };
    assert.deepEqual(
        SESSION_COMMANDS.map(({ id }) => id),
        ['/context', '/compact', '/recap', '/copy', '/export', '/daybreak', '/goal'],
    );

    const refuses = (text, patch) => {
        const { command, args } = parseSlashCommand(SESSION_COMMANDS, text);

        return slashCommandRefusal(command, { ...status, ...patch }, args);
    };

    assert.equal(refuses('/goal start a task', { hasSession: false }), undefined);
    assert.equal(refuses('/recap', { hasSession: false }), 'Open a conversation first.');
    assert.equal(refuses('/context copy', { running: true }), undefined);
    assert.equal(refuses('/goal status', { running: true }), undefined);
    assert.equal(refuses('/export DEBUG', { running: true }), undefined);
    assert.equal(refuses('/export jsonl', { running: true }), 'Wait for the current turn to finish.');
    assert.equal(refuses('/recap notes'), '/recap takes no arguments.');
    assert.equal(refuses('/daybreak', { running: true }), 'Wait for the current turn to finish.');
    assert.equal(
        refuses('/daybreak', { routerId: 'router' }),
        'Select a concrete model before changing Daybreak Blue.',
    );
    const visible = (patch) =>
        discoverSlashCommands(SESSION_COMMANDS, { ...status, ...patch }).some(({ id }) => id === '/daybreak');

    assert.equal(visible({}), true);
    assert.equal(visible({ modelId: 'mock/scripted' }), false);
    assert.equal(visible({ routerId: 'router' }), false);
    assert.equal(parseSlashCommand(SESSION_COMMANDS, '/factory:review'), undefined);
});

test('registered Daybreak action uses only the selected conversation and suppresses busy or duplicate invocations', async () => {
    const app = new AppController();
    const requests = [];
    const admitted = [];
    const onAccepted = () => admitted.push(true);
    const first = Promise.withResolvers();
    let response = first.promise;
    Object.defineProperty(app, 'api', {
        value: {
            toggleDaybreak: (threadId, workspacePath) => {
                requests.push({ threadId, workspacePath });

                return response;
            },
        },
    });
    const modelId = 'openai/gpt-6-sol';
    const session = {
        threadId: 'target',
        workspacePath: '/fixture-project',
        view: { state: { modelId, routing: {} } },
    };

    app.set({ sessions: [{ id: 'target' }, { id: 'sibling', daybreakModelId: 'keep' }] });

    app.set({ sessionActions: new Map([['target', 'archive']]) });
    assert.equal(await runSessionCommand(app, session, '/daybreak', '', onAccepted), 'refused');
    assert.deepEqual(requests, []);

    app.set({ sessionActions: new Map() });
    session.view.state.running = true;
    assert.equal(await runSessionCommand(app, session, '/daybreak', '', onAccepted), 'refused');
    assert.deepEqual(requests, []);
    assert.equal(app.state.toasts.at(-1).message, 'Wait for the current turn to finish.');

    session.view.state.running = false;
    session.view.state.routing.selection = { kind: 'router', routerId: 'fixture-router' };
    assert.equal(await runSessionCommand(app, session, '/daybreak', '', onAccepted), 'refused');
    assert.deepEqual(requests, []);
    assert.equal(app.state.toasts.at(-1).message, 'Select a concrete model before changing Daybreak Blue.');

    session.view.state.routing.selection = undefined;
    assert.equal(await runSessionCommand(app, session, '/daybreak', 'unexpected', onAccepted), 'refused');
    assert.deepEqual(requests, []);
    assert.equal(app.state.toasts.at(-1).message, '/daybreak takes no arguments.');

    assert.deepEqual(admitted, []);
    const pending = runSessionCommand(app, session, '/daybreak', '', onAccepted);
    assert.equal(app.state.commandProgress.get('target'), 'Updating Daybreak Blue…');
    assert.equal(await runSessionCommand(app, session, '/daybreak', '', onAccepted), 'duplicate');
    assert.deepEqual(admitted, [true]);
    assert.deepEqual(requests, [{ threadId: 'target', workspacePath: '/fixture-project' }]);
    first.resolve({ enabled: true, modelId });
    assert.equal(await pending, 'handled');
    assert.deepEqual(app.state.sessions, [
        { id: 'target', daybreakModelId: modelId },
        { id: 'sibling', daybreakModelId: 'keep' },
    ]);
    assert.equal(app.state.toasts.at(-1).message, 'Daybreak Blue on');
    assert.equal(app.state.commandProgress.size, 0);

    response = Promise.reject(new Error('fixture backend denied the operation'));
    await assert.rejects(runSessionCommand(app, session, '/daybreak', ''), /backend denied/);
    assert.equal(app.state.sessions[0].daybreakModelId, modelId);
    assert.equal(app.state.commandProgress.size, 0);

    response = Promise.resolve({ enabled: false, modelId });
    await runSessionCommand(app, session, '/daybreak', '');
    assert.equal(app.state.sessions[0].daybreakModelId, undefined);
    assert.equal(app.state.sessions[1].daybreakModelId, 'keep');
    assert.equal(app.state.toasts.at(-1).message, 'Daybreak Blue off');
    await assert.rejects(runSessionCommand(app, session, '/factory:review', ''), /Unknown slash command/);
    assert.equal(requests.length, 3);
});

test('the registered welcome goal opens no conversation until the objective is accepted', async () => {
    const app = new AppController();
    const created = [];
    const goals = [];
    Object.defineProperty(app, 'newSession', {
        value: async () => {
            created.push(true);

            return { id: 'new-chat', workspacePath: '/selected-workspace' };
        },
    });
    Object.defineProperty(app, 'api', {
        value: {
            goal: async (threadId, workspacePath, action) => {
                goals.push({ threadId, workspacePath, action });

                return { status: 'active', objective: action.objective };
            },
        },
    });

    const pending = runSessionCommand(app, undefined, '/goal', '');
    assert.equal(app.state.dialogs[0].title, 'Start a goal');
    assert.deepEqual(created, []);
    app.answerDialog(undefined);
    await pending;
    assert.deepEqual(created, []);

    await runSessionCommand(app, undefined, '/recap', '');
    assert.equal(app.state.toasts.at(-1).message, 'Open a conversation first.');
    assert.deepEqual(created, []);

    await runSessionCommand(app, undefined, '/goal', 'Implement the fixture');
    assert.equal(created.length, 1);
    assert.deepEqual(goals, [
        {
            threadId: 'new-chat',
            workspacePath: '/selected-workspace',
            action: { action: 'set', objective: 'Implement the fixture' },
        },
    ]);
    assert.equal(app.state.toasts.at(-1).message, 'Goal started');
});

test('concurrent welcome goals share a command slot and release it after completion or failure', async () => {
    const app = new AppController();
    const created = [];
    const goals = [];
    const admitted = [];
    const onAccepted = () => admitted.push(true);
    const pendingCreation = Promise.withResolvers();
    let creation = pendingCreation.promise;
    Object.defineProperty(app, 'newSession', {
        value: () => {
            created.push(true);

            return creation;
        },
    });
    Object.defineProperty(app, 'api', {
        value: {
            goal: async (threadId, workspacePath, action) => {
                goals.push({ threadId, workspacePath, action });

                return { status: 'active', objective: action.objective };
            },
        },
    });

    const first = runSessionCommand(app, undefined, '/goal', 'One objective', onAccepted);
    const duplicate = runSessionCommand(app, undefined, '/goal', 'One objective', onAccepted);
    pendingCreation.resolve({ id: 'first-chat', workspacePath: '/fixture' });
    const results = await Promise.all([first, duplicate]);
    assert.equal(created.length, 1, 'concurrent starts must create only one conversation');
    assert.deepEqual(admitted, [true]);
    assert.deepEqual(results, ['handled', 'duplicate']);
    assert.deepEqual(goals, [
        { threadId: 'first-chat', workspacePath: '/fixture', action: { action: 'set', objective: 'One objective' } },
    ]);
    assert.equal(app.state.commandProgress.size, 0);

    creation = Promise.reject(new Error('fixture creation failed'));
    await assert.rejects(runSessionCommand(app, undefined, '/goal', 'Retry objective'), /fixture creation failed/);
    creation = Promise.resolve({ id: 'retry-chat', workspacePath: '/fixture' });
    assert.equal(await runSessionCommand(app, undefined, '/goal', 'Retry objective'), 'handled');
    assert.equal(created.length, 3);
    assert.equal(goals.length, 2);
    assert.equal(goals[1].threadId, 'retry-chat');
});
