// Real welcome Composer, session creation, ChatView opening delivery, and retry; only service boundaries are faked.
const assert = require('node:assert/strict');
const { Buffer } = require('node:buffer');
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
import 'cybercore-css/dist/cybercore.min.css';
import '/src/renderer/app.css';

const app = new AppController();
const source = '<span>hello</span> ![image](https://example.invalid/image.png) ' + String.fromCharCode(10) + String.fromCharCode(96).repeat(3);
const snapshot = {
    workspacePath: '/repo', capturedAt: '2026-01-01T00:00:00Z',
    selections: ['source.ts'], files: [{ path: 'source.ts', content: source, bytes: new TextEncoder().encode(source).length }],
    excluded: [], bytes: new TextEncoder().encode(source).length,
};
const fixture = window.fixture = { app, snapshot, sent: [], attempts: 0, creations: 0, failCreate: true };
let release;
const pending = new Promise((resolve) => { release = resolve; });
fixture.releaseFailure = release;
const nativeSession = {
    state: async () => ({ tasks: [], modelId: 'mock/scripted' }),
    listMessages: async () => ({ messages: [] }),
    getPermissions: async () => ({}),
    subscribe: async (options) => { fixture.event = options.onEvent; return { unsubscribe() {} }; },
};
Object.defineProperty(app, 'api', { value: {
    createSession: async () => {
        fixture.creations++;
        if (fixture.holdCreate) await fixture.holdCreate;
        if (fixture.failCreate) throw new Error('Fixture session creation failed');
        return { id: fixture.sessionId ?? 'created', workspacePath: '/repo', title: 'Created session', status: 'idle' };
    },
    mastra: { getAgentController: () => ({ session: () => nativeSession }) },
    resumeSession: async () => { if (fixture.holdConnect) await fixture.holdConnect; },
    abortSession: async () => { fixture.aborts = (fixture.aborts ?? 0) + 1; },
    listDirectory: async (path, followSymlinks) => {
        if (followSymlinks !== false) throw new Error('Picker must request no-follow listing');
        return [{name: 'nested', type: 'directory'}, {name: 'dangling', type: 'file', symlink: true}];
    },
    goal: async () => null,
    sessionRouting: async () => ({ turns: [] }),
    contextWindow: async () => null,
    runStatus: async () => ({ version: 1, current: null, stops: [] }),
    customizations: async () => ({ toolListing: { ok: true, modes: [{
        modeId: 'build', modeName: 'Agent', isDefault: false, excluded: [],
        tools: [{ name: 'find_files', description: 'Find workspace files', source: 'workspace', category: 'read', needsApproval: false }],
    }] } }),
    sendMessage: async (threadId, workspacePath, content, _steer, _queue, _id, disabledTools) => {
        fixture.attempts++;
        fixture.disabledTools = disabledTools;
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
    draft: { ...state.draft, workspacePath: '/repo', modelId: 'mock/scripted', modeId: 'removed-agent' },
    workspaces: [{ path: '/repo', controllerId: 'controller', name: 'Repo', branch: 'feature/a-long-branch-name-for-the-chat-header' }],
    sessions: [{id: 'existing', workspacePath: '/repo', title: 'Existing session', status: 'idle'}],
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
            const toolsButton = () => document.querySelector('button[title="Configure tools for the next message"]');
            toolsButton().click();
            await wait(() => document.querySelector('.htp-tool-picker input[type=checkbox]'));
            const picker = document.querySelector('.htp-tool-picker');
            const bounds = picker.getBoundingClientRect();
            check(Math.abs(bounds.left + bounds.width / 2 - innerWidth / 2) < 2, 'tools dialog must be centered horizontally');
            check(Math.abs(bounds.top + bounds.height / 2 - innerHeight / 2) < 2, 'tools dialog must be centered vertically');
            picker.querySelector('input[type=checkbox]').click();
            [...picker.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Apply').click();
            await wait(() => toolsButton().textContent.includes('1 off'));
            type('Explain this source');
            let releaseCreate;
            fixture.holdCreate = new Promise((resolve) => { releaseCreate = resolve; });
            submit();
            await wait(() => fixture.creations === 1);
            fixture.app.selectSession('existing');
            await wait(() => !document.querySelector('.htp-composer--welcome') && document.querySelector('textarea')?.value === '');
            fixture.app.selectSession();
            await wait(() => document.querySelector('.htp-composer--welcome textarea')?.value === 'Explain this source');
            submit();
            check(fixture.creations === 1, 'welcome remount created a duplicate session');
            check(document.querySelector('button[title="Send (Enter)"]').disabled, 'remounted welcome composer must show its pending creation');
            releaseCreate();
            fixture.holdCreate = undefined;
            await wait(() => fixture.app.state.toasts.some((toast) => toast.detail?.includes('Fixture session creation failed')));
            check(document.querySelector('textarea').value === 'Explain this source', 'creation failure lost prompt');
            check(document.querySelector('.htp-context-chip'), 'creation failure lost context');
            fixture.failCreate = false;
            submit();
            await wait(() => fixture.attempts === 1);
            check(JSON.stringify(fixture.disabledTools) === '["find_files"]', 'opening request lost the tool selection');
            const code = document.querySelector('.htp-md pre code');
            check(code, 'captured context must render as a literal JSON code block');
            check(JSON.stringify(JSON.parse(code.textContent)) === JSON.stringify(fixture.snapshot), 'transcript changed captured source bytes');
            check(!document.querySelector('.htp-md img'), 'captured Markdown image became an image element');
            const copyQuestion = code.closest('.htp-msg--user').querySelector('[aria-label="Copy question as Markdown"]');
            check(copyQuestion, 'the user question must have a copy action');
            let copied;
            const bridge = window.htp;
            window.htp = { ...bridge, async copyText(value) { copied = value; } };
            try {
                copyQuestion.click();
                await wait(() => fixture.app.state.toasts.some((toast) => toast.message === 'Question copied as Markdown'));
                const fence = String.fromCharCode(96).repeat(3);
                check(copied.startsWith('Explain this source\\n\\n## Selected file context\\n\\n'), 'copy changed the prompt Markdown');
                check(copied.endsWith(fence + 'json\\n' + JSON.stringify(fixture.snapshot, null, 2) + '\\n' + fence), 'copy changed the captured source Markdown');
            } finally {
                window.htp = bridge;
            }
            check(fixture.app.state.activeSessionId === 'created', 'new session was not selected');
            check(document.querySelector('textarea').value === 'Explain this source', 'pending opening delivery lost editable prompt');
            check(document.querySelector('.htp-context-chip'), 'pending opening delivery lost snapshot chips');
            fixture.app.selectSession('existing');
            await wait(() => document.querySelector('textarea')?.value === '');
            fixture.app.selectSession('created');
            await wait(() => document.querySelector('textarea')?.value === 'Explain this source' && !document.querySelector('textarea').disabled);
            submit();
            check(fixture.attempts === 1, 'session remount duplicated pending opening delivery');
            check(document.querySelector('button[title="Send (Enter)"]').disabled, 'remounted session must show its pending opening request');
            type('Retry this source');
            fixture.releaseFailure();
            await wait(() => fixture.app.state.toasts.some((toast) => toast.detail?.includes('Fixture opening delivery failed')));
            check(document.querySelector('textarea').value === 'Retry this source', 'opening failure overwrote newer prompt edits');
            check(document.querySelector('.htp-context-chip'), 'opening failure lost context for retry');
            submit();
            await wait(() => fixture.sent.length === 1 && !document.querySelector('.htp-context-chip'));
            check(JSON.stringify(fixture.disabledTools) === '["find_files"]', 'retry lost the tool selection');
            check(!toolsButton().textContent.includes('off'), 'successful retry did not clear the tool selection');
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
            check(fixture.disabledTools === undefined, 'tool selection leaked into the next opening request');
            check(document.querySelector('textarea').value === 'Opening succeeds', 'pending successful opening cleared text early');
            fixture.app.selectSession('existing');
            await wait(() => document.querySelector('textarea')?.value === '');
            fixture.app.selectSession('created-success');
            await wait(() => document.querySelector('textarea')?.value === 'Opening succeeds' && !document.querySelector('textarea').disabled);
            submit();
            check(fixture.attempts === 3, 'successful opening was duplicated after remount');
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
            fixture.sessionId = 'created-connecting';
            fixture.app.set({contextDrafts: new Map([[welcomeScope, fixture.snapshot]])});
            await wait(() => document.querySelector('.htp-composer--welcome .htp-context-chip'));
            type('Original connecting opening');
            let releaseConnect;
            fixture.holdConnect = new Promise((resolve) => { releaseConnect = resolve; });
            submit();
            await wait(() => fixture.app.state.activeSessionId === 'created-connecting' && document.querySelector('.htp-composer textarea'));
            const connectingScope = JSON.stringify(['/repo', 'created-connecting']);
            const unsentContext = {...fixture.snapshot, capturedAt: '2026-01-03T00:00:00Z', selections: ['unsent.ts']};
            type('Unsent connecting draft');
            fixture.app.set({contextDrafts: new Map([[connectingScope, unsentContext]])});
            releaseConnect();
            fixture.holdConnect = undefined;
            await wait(() => fixture.sent.length === 3);
            check(fixture.app.state.contextDrafts.get(connectingScope) === unsentContext, 'opening delivery erased context collected while connecting');
            check(document.querySelector('textarea').value === 'Unsent connecting draft', 'opening delivery erased text edited while connecting');
            check(!fixture.sent[2].content.includes('unsent.ts'), 'new connecting context was not part of the queued opening message');

            fixture.app.selectSession();
            fixture.sessionId = 'created-clean';
            fixture.app.set({contextDrafts: new Map([[welcomeScope, fixture.snapshot]])});
            await wait(() => document.querySelector('.htp-composer--welcome .htp-context-chip'));
            type('Clean opening');
            submit();
            await wait(() => fixture.sent.length === 4 && !document.querySelector('.htp-context-chip'));
            check(document.querySelector('textarea').value === '', 'successful opening did not clear its own text');
            check(fixture.attempts === 5, 'opening requests were duplicated');
            fixture.event({type: 'agent_start'});
            await wait(() => [...document.querySelectorAll('button')].some((button) => button.title?.includes('Stop')));
            const title = 'Review the retry behavior before releasing the new webhook delivery pipeline';
            fixture.app.set((state) => ({ sessions: state.sessions.map((session) =>
                session.id === state.activeSessionId ? { ...session, title } : session
            ) }));
            await wait(() => document.querySelector('.htp-title')?.textContent === title);
            const root = document.querySelector('#root');
            root.style.display = 'flex';
            root.style.flexDirection = 'column';
            const header = document.querySelector('.htp-chat__header');
            const titleBounds = () => header.querySelector('.htp-title').getBoundingClientRect();
            const metadata = header.querySelector('.htp-chat__workspace');
            const copyId = header.querySelector('[aria-label="Copy session ID"]');
            const composer = document.querySelector('.htp-composer');
            const stop = composer.querySelector('[title="Stop the agent (Esc)"]');
            const hits = (button) => {
                const { x, y, width, height } = button.getBoundingClientRect();
                return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
            };
            for (const width of [820, 360]) {
                root.style.width = width + 'px';
                check(metadata.getBoundingClientRect().top >= titleBounds().bottom, 'workspace metadata must sit below the title');
                check(titleBounds().right <= copyId.getBoundingClientRect().left, 'title overlaps the session ID action');
                check(composer.scrollWidth <= composer.clientWidth, 'composer overflows at ' + width + 'px');
                check(hits(copyId) && hits(stop), 'chat actions are out of reach at ' + width + 'px');
                check(copyId.querySelector('svg').getBoundingClientRect().width > 0, 'copy icon is hidden at ' + width + 'px');
            }
            root.removeAttribute('style');
            const add = [...document.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Add');
            add.click();
            await wait(() => document.querySelector('[role="menuitem"]'));
            document.querySelector('[role="menuitem"]').click();
            await wait(() => document.querySelector('[aria-label="Browse nested"]'));
            const dangling = [...document.querySelectorAll('dialog label')].find((label) => label.textContent.includes('dangling'));
            check(dangling.querySelector('input').disabled, 'picker must report symlink entries without making them selectable');
            const browse = document.querySelector('[aria-label="Browse nested"]');
            browse.focus();
            const escape = new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true});
            browse.dispatchEvent(escape);
            check(escape.defaultPrevented, 'picker Escape was not consumed');
            await wait(() => !document.querySelector('dialog'));
            check(!fixture.aborts, 'dismissing the picker also aborted the running agent');
            window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));
            await wait(() => fixture.aborts === 1);
            return retried;
        })()`);

        assert.equal(result.threadId, 'created');
        assert.equal(result.workspacePath, '/repo');
        assert.ok(result.content.startsWith('Retry this source\n\n## Selected file context'));
        const snapshot = JSON.parse(
            result.content
                .split('\n\n')
                .at(-1)
                .replace(/^```json\n|\n```$/g, ''),
        );
        const source = '<span>hello</span> ![image](https://example.invalid/image.png) \n```';
        assert.deepEqual(snapshot.files, [{ path: 'source.ts', content: source, bytes: Buffer.byteLength(source) }]);
        console.log(
            'Opening draft: failure/retry, draft ownership, literal Markdown, narrow chat controls, no-follow picker and Escape isolation passed.',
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
