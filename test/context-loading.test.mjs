import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const server = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
});

after(() => server.close());
const { runSessionCommand } = await server.ssrLoadModule('/src/renderer/lib/session-commands.ts');
const { ContextStatus } = await server.ssrLoadModule('/src/renderer/components/ContextStatus.tsx');
const { AppController } = await server.ssrLoadModule('/src/renderer/state/controller.ts');

function fixture() {
    const app = new AppController();
    const session = {
        threadId: 'thread',
        view: { state: { routing: {} } },
        refreshContextWindow: async () => undefined,
    };
    const request = Promise.withResolvers();
    let requests = 0;
    // Delay only the HTTP boundary; real command, dialog, store and component rendering run unchanged.
    Object.defineProperty(app, 'api', {
        configurable: true,
        value: {
            contextSnapshot: () => {
                requests++;

                return request.promise;
            },
        },
    });

    return {
        app,
        session,
        request,
        requests: () => requests,
        markup: () =>
            renderToStaticMarkup(
                createElement(ContextStatus, {
                    app,
                    connection: session,
                    view: { contextWindow: null },
                    settings: null,
                }),
            ),
    };
}

function waitForDialog(app) {
    if (app.state.dialogs.length) {
        return Promise.resolve();
    }

    return new Promise((resolve) => {
        const unsubscribe = app.store.subscribe(() => {
            if (app.state.dialogs.length) {
                unsubscribe();
                resolve();
            }
        });
    });
}

test(
    'context retrieval immediately shows accessible pending feedback and suppresses repeated commands',
    { timeout: 10000 },
    async () => {
        const f = fixture();
        const command = runSessionCommand(f.app, f.session, '/context', '');
        const pending = f.markup();
        assert.match(pending, /Reading context…/);
        assert.match(pending, /aria-busy="true"/);
        assert.match(pending, /disabled=""/);
        assert.match(pending, /role="status"/);
        await runSessionCommand(f.app, f.session, '/context', '');
        assert.equal(f.requests(), 1);
        const shown = waitForDialog(f.app);
        f.request.resolve({ messages: [{ role: 'user', content: 'Saved context' }] });
        await shown;
        assert.equal(f.app.state.dialogs.length, 1);
        assert.equal(f.app.state.dialogs[0].title, 'Retained context');
        assert.match(f.app.state.dialogs[0].message, /Saved context/);
        assert.match(f.markup(), /aria-busy="false"/);
        assert.doesNotMatch(f.markup(), /Reading context…/);
        await runSessionCommand(f.app, f.session, '/context', '');
        assert.equal(f.app.state.dialogs.length, 1, 'an open result dialog does not queue duplicate dialogs');
        assert.equal(f.requests(), 1);
        f.app.answerDialog(false);
        await command;
        assert.equal(f.app.state.commandProgress.size, 0);
    },
);

for (const [threadId, disabled] of [
    ['thread', true],
    ['other-thread', false],
]) {
    test(
        `pending recap in ${threadId} ${disabled ? 'disables' : 'does not disable'} context inspection`,
        { timeout: 10000 },
        async () => {
            const f = fixture();
            const recap = Promise.withResolvers();
            Object.defineProperty(f.app, 'api', {
                configurable: true,
                value: { ...f.app.api, recapConversation: () => recap.promise },
            });
            const command = runSessionCommand(f.app, { ...f.session, threadId }, '/recap', '');
            const pending = f.markup();

            if (disabled) {
                assert.match(pending, /disabled=""/);
            } else {
                assert.doesNotMatch(pending, /disabled=""/);
            }

            assert.match(pending, /aria-busy="false"/);
            assert.doesNotMatch(pending, /Reading context…/);
            assert.equal(f.requests(), 0);

            const shown = waitForDialog(f.app);
            recap.resolve({ summary: 'Conversation summary' });
            await shown;
            assert.equal(f.app.state.dialogs[0].title, 'Conversation recap');
            f.app.answerDialog(false);
            await command;
            assert.doesNotMatch(f.markup(), /disabled=""/);
        },
    );
}

test(
    'context failure clears progress, propagates the error for feedback, and permits retry',
    { timeout: 10000 },
    async () => {
        const f = fixture();
        const command = runSessionCommand(f.app, f.session, '/context', '');
        const rejected = assert.rejects(command, /Context unavailable/);
        f.request.reject(new Error('Context unavailable'));
        await rejected;
        assert.equal(f.app.state.commandProgress.size, 0);
        assert.equal(f.app.state.dialogs.length, 0);
        assert.doesNotMatch(f.markup(), /Reading context…/);
        // Replace the failed network response; command guards and UI state must have been released.
        Object.defineProperty(f.app, 'api', {
            configurable: true,
            value: { contextSnapshot: async () => ({ messages: [] }) },
        });
        const shown = waitForDialog(f.app);
        const retried = runSessionCommand(f.app, f.session, '/context', '');
        await shown;
        assert.equal(f.app.state.dialogs[0].title, 'Retained context');
        f.app.answerDialog(false);
        await retried;
        assert.equal(f.app.state.commandProgress.size, 0);
    },
);
