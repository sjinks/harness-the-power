// Real Composer input/keyboard submission; only HTTP and the native save dialog are replaced.
const assert = require('node:assert/strict');
const console = require('node:console');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { clearTimeout, setTimeout } = require('node:timers');
const { app, BrowserWindow } = require('electron');

const profile = mkdtempSync(join(tmpdir(), 'htp-diagnostic-composer-'));
app.setPath('userData', profile);

async function run() {
    await app.whenReady();
    const { createServer } = await import('vite');
    const window = new BrowserWindow({ show: false });
    const fixture = `<!doctype html><html><body><div id="root"></div>
        <script>window.fixtureReady = new Promise((resolve, reject) => {
            window.fixtureLoaded = resolve;
            window.fixtureFailed = reject;
        });</script>
        <script type="module">
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { flushSync } from 'react-dom';
        import { Composer } from '/src/renderer/components/Composer.tsx';
        import { AppController } from '/src/renderer/state/controller.ts';
        import { Store, useStore } from '/src/renderer/state/store.ts';
        import { contextScope, setPromptDraft } from '/src/renderer/lib/file-context.ts';

        const root = createRoot(document.getElementById('root'));
        function waitFor(app, predicate) {
            if (predicate()) return Promise.resolve();
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    unsubscribe();
                    reject(new Error('Composer state did not settle'));
                }, 10000);
                const unsubscribe = app.store.subscribe(() => {
                    if (predicate()) {
                        clearTimeout(timer);
                        unsubscribe();
                        resolve();
                    }
                });
            });
        }
        window.submitCommand = async (command, accept = true) => {
            const app = new AppController();
            const saved = [];
            const bundle = { format: 'htp-session-diagnostics', version: 1, runningAtStart: true };
            Object.defineProperty(app, 'api', { value: { sessionDiagnostics: async () => bundle } });
            window.htp = { saveTranscript: async (filename, content) => {
                saved.push({ filename, content });
                return true;
            } };
            const view = {
                running: true, submitting: false, status: 'live',
                routing: {}, permissions: {}, threadSettings: {}, queuedMessages: [],
            };
            const session = { connection: { threadId: 'thread', workspacePath: '/workspace', view: { state: view } }, view };
            flushSync(() => root.render(React.createElement(Composer, { key: command + accept, app, session, placeholder: '' })));
            const textarea = document.querySelector('textarea');
            const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
            flushSync(() => {
                setValue.call(textarea, command);
                textarea.dispatchEvent(new Event('input', { bubbles: true }));
            });
            textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            await waitFor(app, () => app.state.dialogs.length > 0 || app.state.toasts.length > 0);
            const warning = app.state.dialogs[0]?.message;
            if (warning) {
                app.answerDialog(accept);
                await waitFor(app, () => !app.state.commandProgress.has('thread'));
            }
            return { warning, saved, toasts: app.state.toasts.map(({ message }) => message) };
        };
        let slashFixtureKey = 0;
        window.exerciseSlash = async ({ command, modelId = 'openai/gpt-6-sol', routerId, running = false, tab = false, livePatch, newerDraft }) => {
            const app = new AppController();
            const requests = [];
            const sent = [];
            const view = {
                running, submitting: false, status: 'live', modelId,
                routing: { selection: routerId ? {kind: 'router', routerId} : undefined },
                permissions: {}, threadSettings: {}, queuedMessages: [],
            };
            const viewStore = new Store(view);
            const connection = {
                threadId: 'thread', workspacePath: '/workspace', view: viewStore,
                send: async (content) => { sent.push(content); },
            };
            function Panel() {
                const current = useStore(viewStore);
                return React.createElement(Composer, { app, session: { connection, view: current }, placeholder: '' });
            }
            app.set({
                sessions: [{id: 'thread'}, {id: 'sibling', daybreakModelId: 'keep'}],
                customizations: {skills: [{name: 'daybreak', description: 'Colliding skill', userInvocable: true}]},
            });
            Object.defineProperty(app, 'api', { value: {
                toggleDaybreak: async (threadId, workspacePath) => {
                    requests.push([threadId, workspacePath]);
                    if (modelId === 'mock/scripted') throw new Error('Unsupported model');
                    return { enabled: true, modelId };
                },
            } });
            flushSync(() => root.render(React.createElement(Panel, { key: 'slash-' + (++slashFixtureKey) })));
            const textarea = document.querySelector('textarea');
            const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
            flushSync(() => {
                setValue.call(textarea, command);
                textarea.dispatchEvent(new Event('input', { bubbles: true }));
            });
            const suggestions = [...document.querySelectorAll('.htp-slash__label')].map((element) => element.textContent);
            if (tab) {
                flushSync(() => textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })));
            }
            const completed = textarea.value;
            // A live state change can precede Enter before React commits the new snapshot.
            if (livePatch) viewStore.set(livePatch);
            if (newerDraft !== undefined) setPromptDraft(app, contextScope('/workspace', 'thread'), newerDraft);
            textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            await waitFor(app, () => !app.state.commandProgress.size && (app.state.toasts.length > 0 || sent.length > 0));
            await new Promise(resolve => setTimeout(resolve, 0));
            return { suggestions, completed, draft: textarea.value, requests, sent, toasts: app.state.toasts, sessions: app.state.sessions };
        };
        window.exerciseDuplicateContext = async () => {
            const app = new AppController();
            const view = { running: false, submitting: false, status: 'live', routing: {},
                permissions: {}, threadSettings: {}, queuedMessages: [] };
            const requests = [];
            const connection = { threadId: 'thread', workspacePath: '/workspace', view: { state: view },
                refreshContextWindow: async () => undefined };
            Object.defineProperty(app, 'api', { value: {
                contextSnapshot: async () => { requests.push(true); return { messages: [] }; },
            } });
            flushSync(() => root.render(React.createElement(Composer, { key: 'duplicate-context',
                app, session: { connection, view }, placeholder: '' })));
            const textarea = document.querySelector('textarea');
            const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
            const enter = (text) => {
                flushSync(() => {
                    setValue.call(textarea, text);
                    textarea.dispatchEvent(new Event('input', { bubbles: true }));
                });
                textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            };
            enter('/context');
            await waitFor(app, () => app.state.dialogs.length === 1 && !app.state.commandProgress.size);
            enter('/context');
            await new Promise(resolve => setTimeout(resolve, 0));
            const result = { draft: textarea.value, requests, dialogs: app.state.dialogs.length };
            app.answerDialog(false);
            return result;
        };
        window.fixtureLoaded();
        </script></body></html>`;
    const server = await createServer({
        configFile: false,
        server: { port: 0, hmr: false },
        plugins: [
            {
                name: 'diagnostic-composer-fixture',
                configureServer(server) {
                    server.middlewares.use('/__diagnostic_composer', async (_request, response) => {
                        response.setHeader('Content-Type', 'text/html');
                        response.end(await server.transformIndexHtml('/__diagnostic_composer.html', fixture));
                    });
                },
            },
        ],
    });

    try {
        await server.listen();
        await window.loadURL(`${server.resolvedUrls.local[0]}__diagnostic_composer`);
        let timer;
        await Promise.race([
            window.webContents.executeJavaScript('window.fixtureReady'),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('Composer fixture did not load')), 15_000);
            }),
        ]).finally(() => clearTimeout(timer));

        for (const command of ['/export debug', '/EXPORT DEBUG']) {
            const result = await window.webContents.executeJavaScript(
                `window.submitCommand(${JSON.stringify(command)})`,
            );

            assert.match(result.warning, /credentials or other sensitive information/);
            assert.equal(result.saved.length, 1);
            assert.equal(result.saved[0].filename, 'session-thread-debug.json');
            assert.equal(JSON.parse(result.saved[0].content).runningAtStart, true);
        }

        const declined = await window.webContents.executeJavaScript("window.submitCommand('/export debug', false)");
        assert.match(declined.warning, /credentials or other sensitive information/);
        assert.deepEqual(declined.saved, []);

        for (const command of ['/export', '/export jsonl', '/export markdown', '/export debug extra']) {
            const result = await window.webContents.executeJavaScript(
                `window.submitCommand(${JSON.stringify(command)})`,
            );

            assert.equal(result.warning, undefined);
            assert.deepEqual(result.saved, []);
            assert.ok(result.toasts.includes('Wait for the current turn to finish.'));
        }

        const slash = (input) => window.webContents.executeJavaScript(`window.exerciseSlash(${JSON.stringify(input)})`);
        const daybreak = await slash({ command: '/dayb', tab: true });
        assert.deepEqual(daybreak.suggestions, ['/daybreak'], 'the contributed action wins over a colliding skill');
        assert.equal(daybreak.completed, '/daybreak');
        assert.equal(daybreak.draft, '', 'an admitted command consumes its draft');
        assert.deepEqual(daybreak.requests, [['thread', '/workspace']]);
        assert.deepEqual(daybreak.sent, []);
        assert.ok(daybreak.toasts.some(({ message }) => message === 'Daybreak Blue on'));
        assert.equal(daybreak.sessions[0].daybreakModelId, 'openai/gpt-6-sol');
        assert.equal(daybreak.sessions[1].daybreakModelId, 'keep');

        const router = await slash({ command: '/daybreak', routerId: 'fixture-router' });
        assert.deepEqual(router.suggestions, []);
        assert.deepEqual(router.requests, []);
        assert.deepEqual(router.sent, []);
        assert.ok(router.toasts.some(({ message }) => message.includes('Select a concrete model')));

        const busy = await slash({ command: '/daybreak', running: true });
        assert.deepEqual(busy.requests, []);
        assert.deepEqual(busy.sent, []);
        assert.ok(busy.toasts.some(({ message }) => message === 'Wait for the current turn to finish.'));
        assert.equal(busy.draft, '/daybreak');

        for (const livePatch of [
            { running: true },
            { submitting: true },
            { routing: { selection: { kind: 'router', routerId: 'late-router' } } },
        ]) {
            const stale = await slash({ command: '/daybreak', livePatch });
            assert.deepEqual(stale.requests, []);
            assert.deepEqual(stale.sent, []);
            assert.equal(stale.draft, '/daybreak', 'a late live-state refusal keeps the typed draft');
        }

        const newer = await slash({ command: '/daybreak', newerDraft: 'A newer prompt' });
        assert.deepEqual(newer.requests, [['thread', '/workspace']]);
        assert.equal(newer.draft, 'A newer prompt', 'an admitted stale event does not erase a newer draft');

        const duplicate = await window.webContents.executeJavaScript('window.exerciseDuplicateContext()');
        assert.deepEqual(duplicate.requests, [true]);
        assert.equal(duplicate.dialogs, 1);
        assert.equal(duplicate.draft, '/context', 'a suppressed duplicate leaves the draft for a later retry');

        const unsupported = await slash({ command: '/daybreak', modelId: 'mock/scripted' });
        assert.deepEqual(unsupported.suggestions, []);
        assert.deepEqual(
            unsupported.requests,
            [['thread', '/workspace']],
            'typed command still reaches the authoritative backend',
        );
        assert.deepEqual(unsupported.sent, []);
        assert.ok(unsupported.toasts.some(({ detail }) => detail?.includes('Unsupported model')));
        assert.equal(unsupported.draft, '/daybreak', 'an accepted command rejected by the backend restores the draft');

        const unknown = await slash({ command: '/factory:review issue 42' });
        assert.deepEqual(unknown.requests, []);
        assert.deepEqual(unknown.sent, ['/factory:review issue 42']);
        console.log(
            'Composer slash commands: Daybreak discovery, keyboard completion, refusal, runtime failure and unknown prompt passed',
        );
        console.log('Composer diagnostic export: active-turn consent, save, decline and legacy guards passed');
    } finally {
        window.destroy();
        await server.close();
    }
}

run().then(
    () => {
        rmSync(profile, { recursive: true, force: true });
        app.quit();
    },
    (error) => {
        console.error(error);
        rmSync(profile, { recursive: true, force: true });
        app.exit(1);
    },
);
