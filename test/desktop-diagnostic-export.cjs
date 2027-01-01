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
            const session = {
                connection: { threadId: 'thread', workspacePath: '/workspace' },
                view: {
                    running: true, submitting: false, status: 'live',
                    routing: {}, permissions: {}, threadSettings: {},
                },
            };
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
