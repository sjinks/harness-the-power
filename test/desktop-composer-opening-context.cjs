// Real welcome Composer, session creation, ChatView opening delivery, and retry; only service boundaries are faked.
const assert = require('node:assert/strict');
const console = require('node:console');
const process = require('node:process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { app, BrowserWindow } = require('electron');

const home = mkdtempSync(join(tmpdir(), 'htp-opening-context-'));
app.setPath('userData', home);

const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { ChatView } from '/src/renderer/components/ChatView.tsx';
import { AppController } from '/src/renderer/state/controller.ts';
import { contextScope, setContextDraft } from '/src/renderer/lib/file-context.ts';
import '/src/renderer/app.css';

const app = new AppController();
const snapshot = {
    workspacePath: '/repo', capturedAt: '2026-01-01T00:00:00Z',
    selections: ['source.ts'], files: [{ path: 'source.ts', content: 'original', bytes: 8 }],
    excluded: [], bytes: 8,
};
const fixture = window.fixture = { app, snapshot, sent: [], attempts: 0, failCreate: true };
let release;
const pending = new Promise((resolve) => { release = resolve; });
fixture.releaseFailure = release;
const nativeSession = {
    state: async () => ({ tasks: [], modelId: 'mock/scripted' }),
    listMessages: async () => ({ messages: [] }),
    getPermissions: async () => ({}),
    subscribe: async () => ({ unsubscribe() {} }),
};
Object.defineProperty(app, 'api', { value: {
    createSession: async () => {
        if (fixture.failCreate) throw new Error('Fixture session creation failed');
        return { id: fixture.sessionId ?? 'created', workspacePath: '/repo', title: 'Created session', status: 'idle' };
    },
    mastra: { getAgentController: () => ({ session: () => nativeSession }) },
    resumeSession: async () => undefined,
    goal: async () => null,
    sessionRouting: async () => ({ turns: [] }),
    contextWindow: async () => null,
    sendMessage: async (threadId, workspacePath, content) => {
        fixture.attempts++;
        if (fixture.attempts === 1) {
            await pending;
            throw new Error('Fixture opening delivery failed');
        }
        if (fixture.holdSuccess) {
            await fixture.holdSuccess;
        }
        fixture.sent.push({ threadId, workspacePath, content });
    },
} });
// Catalog/git refreshes do not participate in draft ownership or message delivery.
app.loadModels = async () => undefined;
app.refreshGit = async () => undefined;
app.loadSessionEdits = async () => undefined;
app.loadCustomizations = async () => undefined;
app.set((state) => ({
    draft: { ...state.draft, workspacePath: '/repo', modelId: 'mock/scripted' },
    workspaces: [{ path: '/repo', controllerId: 'controller', name: 'Repo' }],
}));
setContextDraft(app, contextScope('/repo'), snapshot);
createRoot(document.getElementById('root')).render(React.createElement(ChatView, { app }));
`;

async function run() {
    await app.whenReady();
    const { createServer } = await import('vite');
    const server = await createServer({
        configFile: false,
        appType: 'custom',
        server: { host: '127.0.0.1', port: 0, hmr: false },
        plugins: [
            {
                name: 'opening-context-fixture',
                resolveId(id) {
                    if (id === '/__fixture.js') return '\0opening-context';
                },
                load(id) {
                    if (id === '\0opening-context') return entry;
                },
                configureServer(server) {
                    server.middlewares.use((req, res, next) => {
                        if (req.url !== '/') {
                            next();
                            return;
                        }
                        res.setHeader('Content-Type', 'text/html');
                        res.end('<div id="root"></div><script type="module" src="/__fixture.js"></script>');
                    });
                },
            },
        ],
    });
    const window = new BrowserWindow({ show: false, width: 1000, height: 800 });
    window.webContents.on('console-message', (event) => console.error(event.message));
    try {
        await server.listen();
        await window.loadURL(server.resolvedUrls.local[0]);
        const result = await window.webContents.executeJavaScript(`(async () => {
            const check = (value, message) => { if (!value) throw new Error(message); };
            const wait = (predicate) => new Promise((resolve, reject) => {
                const interval = setInterval(() => {
                    if (predicate()) {
                        clearInterval(interval);
                        clearTimeout(timeout);
                        resolve();
                    }
                }, 10);
                const timeout = setTimeout(() => {
                    clearInterval(interval);
                    reject(new Error('Opening context did not settle: ' + document.body.innerText));
                }, 10000);
            });
            const type = (text) => {
                const textarea = document.querySelector('textarea');
                Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(textarea, text);
                textarea.dispatchEvent(new Event('input', { bubbles: true }));
            };
            const submit = () => document.querySelector('textarea').dispatchEvent(
                new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
            );
            await wait(() => document.querySelector('textarea') && document.querySelector('.htp-context-chip'));
            type('Explain this source');
            submit();
            await wait(() => fixture.app.state.toasts.some((toast) => toast.detail?.includes('Fixture session creation failed')));
            check(document.querySelector('textarea').value === 'Explain this source', 'creation failure lost prompt');
            check(document.querySelector('.htp-context-chip'), 'creation failure lost context');
            fixture.failCreate = false;
            submit();
            await wait(() => fixture.attempts === 1);
            check(fixture.app.state.activeSessionId === 'created', 'new session was not selected');
            check(document.querySelector('textarea').value === 'Explain this source', 'pending opening delivery lost editable prompt');
            check(document.querySelector('.htp-context-chip'), 'pending opening delivery lost snapshot chips');
            type('Retry this source');
            fixture.releaseFailure();
            await wait(() => fixture.app.state.toasts.some((toast) => toast.detail?.includes('Fixture opening delivery failed')));
            check(document.querySelector('textarea').value === 'Retry this source', 'opening failure overwrote newer prompt edits');
            check(document.querySelector('.htp-context-chip'), 'opening failure lost context for retry');
            submit();
            await wait(() => fixture.sent.length === 1 && !document.querySelector('.htp-context-chip'));
            check(document.querySelector('textarea').value === '', 'successful retry did not clear prompt');
            check(fixture.attempts === 2, 'opening delivery was duplicated');
            const retried = fixture.sent[0];

            fixture.app.selectSession();
            fixture.sessionId = 'created-success';
            const welcomeScope = JSON.stringify(['/repo', null]);
            fixture.app.set({contextDrafts: new Map([[welcomeScope, fixture.snapshot]])});
            await wait(() => document.querySelector('.htp-composer--welcome .htp-context-chip'));
            type('Opening succeeds');
            let releaseSuccess;
            fixture.holdSuccess = new Promise((resolve) => { releaseSuccess = resolve; });
            submit();
            await wait(() => fixture.attempts === 3);
            check(document.querySelector('textarea').value === 'Opening succeeds', 'pending successful opening cleared text early');
            const sessionScope = JSON.stringify(['/repo', 'created-success']);
            type('Keep this newer draft');
            const newerContext = {...fixture.snapshot, capturedAt: '2026-01-02T00:00:00Z'};
            fixture.app.set({contextDrafts: new Map([[sessionScope, newerContext]])});
            releaseSuccess();
            fixture.holdSuccess = undefined;
            await wait(() => fixture.sent.length === 2);
            check(document.querySelector('textarea').value === 'Keep this newer draft', 'successful opening erased newer text');
            check(fixture.app.state.contextDrafts.get(sessionScope) === newerContext, 'successful opening erased newer context');

            fixture.app.selectSession();
            fixture.sessionId = 'created-clean';
            fixture.app.set({contextDrafts: new Map([[welcomeScope, fixture.snapshot]])});
            await wait(() => document.querySelector('.htp-composer--welcome .htp-context-chip'));
            type('Clean opening');
            submit();
            await wait(() => fixture.sent.length === 3 && !document.querySelector('.htp-context-chip'));
            check(document.querySelector('textarea').value === '', 'successful opening did not clear its own text');
            check(fixture.attempts === 4, 'opening requests were duplicated');
            return retried;
        })()`);
        assert.equal(result.threadId, 'created');
        assert.equal(result.workspacePath, '/repo');
        assert.ok(result.content.startsWith('Retry this source\n\n## Selected file context'));
        const snapshot = JSON.parse(result.content.split('\n\n').at(-1));
        assert.deepEqual(snapshot.files, [{ path: 'source.ts', content: 'original', bytes: 8 }]);
        console.log(
            'Opening draft: creation failure, pending ownership, delivery failure, editable retry, newer-draft preservation, and success cleanup passed.',
        );
    } finally {
        window.destroy();
        await server.close();
    }
}

run()
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    })
    .finally(() => {
        rmSync(home, { recursive: true, force: true });
        app.exit(process.exitCode ?? 0);
    });
