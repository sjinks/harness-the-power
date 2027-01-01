import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const server = await createServer({ configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(() => server.close());
const { SessionConnection } = await server.ssrLoadModule('/src/renderer/hooks/useSession.ts');
const { runGoalCommand } = await server.ssrLoadModule('/src/renderer/lib/session-commands.ts');
const { SettingsView } = await server.ssrLoadModule('/src/renderer/components/SettingsView.tsx');
const { AppController } = await server.ssrLoadModule('/src/renderer/state/controller.ts');

test('live native unlimited goal events display a disabled limit rather than the storage ceiling', async (t) => {
    let onEvent;
    // The transport is faked; the production subscription handler and goal dialog remain unchanged.
    const session = {
        state: async () => ({}),
        listMessages: async () => ({ messages: [] }),
        getPermissions: async () => ({}),
        subscribe: async (options) => {
            onEvent = options.onEvent;

            return { unsubscribe() {} };
        },
    };
    const api = {
        mastra: { getAgentController: () => ({ session: () => session }) },
        resumeSession: async () => undefined,
        runStatus: async () => ({ version: 1, current: null, stops: [] }),
        goal: async () => null,
        sessionRouting: async () => ({ turns: [] }),
        contextWindow: async () => null,
    };
    const connection = new SessionConnection(api, {
        controllerId: 'controller',
        threadId: 'thread',
        onChanged() {},
        onError(error) {
            assert.fail(error);
        },
    });

    t.after(() => connection.close());
    await connection.open();

    for (const [nativeMaxRuns, expected, label] of [
        [Number.MAX_SAFE_INTEGER, 0, '4 evaluations (limit disabled)'],
        [7, 7, '4 of 7 evaluations'],
    ]) {
        onEvent({
            type: 'goal_evaluation',
            payload: { objective: 'Finish the requirement', status: 'active', iteration: 4, maxRuns: nativeMaxRuns },
        });
        assert.equal(connection.view.state.goal.maxRuns, expected);
        const dialogs = [];
        await runGoalCommand(
            {
                api: { goal: async () => connection.view.state.goal },
                confirm: async (dialog) => dialogs.push(dialog),
            },
            { threadId: 'thread' },
            'status',
        );
        assert.ok(dialogs[0].message.includes(label));
        assert.ok(!dialogs[0].message.includes(String(Number.MAX_SAFE_INTEGER)));
    }
});

test('execution settings render saved zero values with zero minimums and disabled-limit help', (t) => {
    const previousStorage = globalThis.localStorage;
    const previousWindow = globalThis.window;
    // Supply only browser-host globals needed for static rendering, not settings or validation logic.
    globalThis.localStorage = { getItem: () => null };
    globalThis.window = {};
    t.after(() => {
        if (previousStorage === undefined) {
            delete globalThis.localStorage;
        } else {
            globalThis.localStorage = previousStorage;
        }

        if (previousWindow === undefined) {
            delete globalThis.window;
        } else {
            globalThis.window = previousWindow;
        }
    });
    const app = new AppController();
    app.set({ settings: { executionMaxSteps: 0, executionMaxTokens: 0, executionStagnantSteps: 0, goalMaxRuns: 0 } });
    const markup = renderToStaticMarkup(createElement(SettingsView, { app }));

    for (const label of [
        'Model steps per execution',
        'Reported tokens per execution',
        'Stagnation threshold',
        'Goal evaluations per execution',
    ]) {
        const input = markup.match(new RegExp(`<input[^>]*aria-label="${label}"[^>]*>`))?.[0];
        assert.ok(input, `missing ${label} input`);
        assert.match(input, /min="0"/);
        assert.match(input, /value="0"/);
    }

    assert.equal(markup.split('0 = disabled.').length - 1, 4);
});
