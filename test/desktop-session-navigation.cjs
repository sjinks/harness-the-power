// Real sidebar and chat header with the production controller; only the runtime transport is synthetic.
const assert = require('node:assert/strict');
const console = require('node:console');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { performance } = require('node:perf_hooks');
const process = require('node:process');
const { setTimeout: delay } = require('node:timers/promises');
const { URL } = require('node:url');
const { app, BrowserWindow } = require('electron');

const profile = mkdtempSync(join(tmpdir(), 'htp-session-navigation-'));
app.setPath('userData', profile);
const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { Sidebar } from '/src/renderer/components/Sidebar.tsx';
import { ChatView } from '/src/renderer/components/ChatView.tsx';
import { AppController } from '/src/renderer/state/controller.ts';
import 'cybercore-css/dist/cybercore.min.css';
import '/src/renderer/app.css';

const workspace = (path) => ({
    path, name: path.slice(1), controllerId: path.slice(1), isGitRepo: false,
    resourcePrefix: path.slice(1), trusted: true, trustReasons: [],
});
const session = (id, title, workspacePath, done = false) => ({
    id, title, workspacePath, done, status: 'idle',
    createdAt: '2027-01-01T00:00:00Z', updatedAt: '2027-01-01T00:00:00Z',
});
const app = new AppController();
const fixture = window.fixture = {
    app, renames: [], opened: [],
    sessions: [
        session('alpha', 'Alpha unique session', '/alpha'),
        session('beta', 'Beta session', '/beta'),
        session('quick', 'Quick session'),
        session('closed', 'Closed unique session', '/closed'),
        session('archived', 'Archived unique session', '/gone', true),
    ],
};
const native = {
    state: async () => ({}),
    listMessages: async () => ({ messages: [] }),
    getPermissions: async () => ({}),
    subscribe: async () => ({ unsubscribe() {} }),
};
Object.defineProperty(app, 'api', { value: {
    mastra: { getAgentController: () => ({ session: () => native }) },
    resumeSession: async () => undefined,
    goal: async () => null,
    sessionRouting: async () => ({ turns: [] }),
    contextWindow: async () => null,
    runStatus: async () => ({ version: 1, current: null, stops: [] }),
    queuedMessages: async () => [],
    models: async () => ({ models: [], modes: [] }),
    gitStatus: async () => null,
    sessionEdits: async () => [],
    customizations: async () => ({ agents: [], skills: [], instructions: [], mcpServers: [], hooks: [] }),
    sessions: async () => structuredClone(fixture.sessions),
    renameSession: async (id, title, path) => {
        fixture.renames.push([id, title, path]);
        fixture.sessions = fixture.sessions.map(item => item.id === id ? {...item, title} : item);
    },
    openWorkspace: async (path) => {
        fixture.opened.push(path);
        return workspace(path);
    },
}});
app.set({
    phase: 'ready', workspaces: [workspace('/alpha'), workspace('/beta')],
    sessions: structuredClone(fixture.sessions), activeSessionId: 'alpha', draft: { workspacePath: '/alpha' },
    customizationsWorkspacePath: '/alpha',
});
createRoot(document.getElementById('root')).render(
    React.createElement('div', {className:'htp-root'},
        React.createElement('div', {className:'htp-body'},
            React.createElement(Sidebar, {app}),
            React.createElement('main', {className:'htp-main'}, React.createElement(ChatView, {app})))));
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
                name: 'session-navigation-fixture',
                resolveId(id) {
                    if (id === '/__fixture.js') return '\0session-navigation-fixture.js';
                },
                load(id) {
                    if (id === '\0session-navigation-fixture.js') return entry;
                },
                configureServer(server) {
                    server.middlewares.use((req, res, next) => {
                        if (req.url !== '/') return next();
                        res.setHeader('Content-Type', 'text/html');
                        res.end('<div id="root"></div><script type="module" src="/__fixture.js"></script>');
                    });
                },
            },
        ],
    });
    const window = new BrowserWindow({
        show: false,
        width: 940,
        height: 700,
        webPreferences: { backgroundThrottling: false },
    });
    const externalRequests = [];
    window.webContents.session.webRequest.onBeforeRequest((details, callback) => {
        const url = new URL(details.url);
        const allowed = url.hostname === '127.0.0.1' || url.protocol === 'data:' || url.protocol === 'blob:';

        if (!allowed) externalRequests.push(details.url);

        callback({ cancel: !allowed });
    });
    const evaluate = (code) => window.webContents.executeJavaScript(code);
    const wait = async (condition, label) => {
        const start = performance.now();

        while (!(await evaluate(`Boolean(${condition})`))) {
            if (performance.now() - start > 10_000) throw new Error('Timed out waiting for ' + label);
            await delay(10);
        }
    };
    const key = async (key, code, windowsVirtualKeyCode, text) => {
        const params = { key, code, windowsVirtualKeyCode };
        await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
            type: 'keyDown',
            ...params,
            ...(text && { text }),
        });
        await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...params });
    };
    const insert = (text) => window.webContents.debugger.sendCommand('Input.insertText', { text });
    const filter = 'document.querySelector(\'[aria-label="Filter sessions"]\')';
    const title = 'document.querySelector(".htp-title")';
    const edit = 'document.querySelector(\'input[aria-label="Session title"]\')';
    const workspaceToggle = (name) =>
        `[...document.querySelectorAll('.htp-group__toggle')].find(btn=>btn.textContent.trim()===${JSON.stringify(name)})`;
    const doneToggle = `[...document.querySelectorAll('.htp-group__header--button')].find(btn=>btn.textContent.trim().startsWith('Done'))`;
    const visibleTitles = () =>
        evaluate(
            `[...document.querySelectorAll('.htp-sidebar [role=treeitem]')].filter(el=>el.getClientRects().length).map(el=>el.querySelector('.htp-session__title').textContent)`,
        );
    const visibleGroups = () =>
        evaluate(
            `[...document.querySelectorAll('.htp-sidebar__tree .htp-group')].filter(el=>el.getClientRects().length).map(el=>el.querySelector('.htp-group__header').innerText)`,
        );
    const search = async (text) => {
        await evaluate(`(() => {
            const input = ${filter};
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(text)});
            input.dispatchEvent(new Event('input',{bubbles:true}));
        })()`);
        await delay(50);
    };
    const testFilter = async () => {
        await evaluate(`(${workspaceToggle('alpha')}).click()`);
        await wait(`(${workspaceToggle('alpha')}).getAttribute('aria-expanded') === 'false'`, 'collapsed Alpha');
        assert.equal(await evaluate(`(${workspaceToggle('beta')}).getAttribute('aria-expanded')`), 'true');
        assert.equal(await evaluate(`(${doneToggle}).getAttribute('aria-expanded')`), 'false');

        await search('  ALPHA UNIQUE  ');
        assert.deepEqual(
            await visibleTitles(),
            ['Alpha unique session'],
            'search reveals a matching collapsed workspace',
        );
        assert.equal((await visibleGroups()).length, 1, 'unrelated groups are hidden');
        assert.equal(await evaluate(`(${workspaceToggle('alpha')}).getAttribute('aria-expanded')`), 'true');
        await evaluate(`(${workspaceToggle('alpha')}).click()`);
        assert.deepEqual(await visibleTitles(), ['Alpha unique session'], 'filter keeps the match visible');

        await search('Archived unique');
        assert.deepEqual(await visibleTitles(), ['Archived unique session'], 'search reveals archived history');
        assert.equal((await visibleGroups()).length, 1);
        assert.equal(await evaluate(`(${doneToggle}).getAttribute('aria-expanded')`), 'true');

        await search('Closed unique');
        assert.deepEqual(
            await visibleTitles(),
            ['Closed unique session'],
            'closed workspace history remains searchable',
        );
        assert.equal((await visibleGroups()).length, 1);
        assert.deepEqual(await evaluate('fixture.opened'), [], 'search does not open closed workspaces');

        await search('no such session');
        assert.deepEqual(await visibleTitles(), []);
        assert.deepEqual(await visibleGroups(), []);
        assert.match(await evaluate('document.querySelector(".htp-sidebar__tree").innerText'), /No matching sessions/);

        await search('   ');
        assert.deepEqual(await visibleTitles(), ['Quick session', 'Beta session', 'Closed unique session']);
        assert.equal(await evaluate(`(${workspaceToggle('alpha')}).getAttribute('aria-expanded')`), 'false');
        assert.equal(await evaluate(`(${workspaceToggle('beta')}).getAttribute('aria-expanded')`), 'true');
        assert.equal(await evaluate(`(${doneToggle}).getAttribute('aria-expanded')`), 'false');
        await evaluate(`(${doneToggle}).click()`);
        await search('Alpha unique');
        await search('');
        assert.equal(
            await evaluate(`(${doneToggle}).getAttribute('aria-expanded')`),
            'true',
            'previous expanded Done state restored',
        );
        assert.deepEqual(await visibleTitles(), [
            'Quick session',
            'Beta session',
            'Closed unique session',
            'Archived unique session',
        ]);
    };
    const testTitle = async () => {
        assert.equal(await evaluate(`(${title}).getAttribute('aria-label')`), 'Alpha unique session, rename session');
        await evaluate(`(${title}).focus()`);
        await key('Enter', 'Enter', 13, '\r');
        await wait(`!!(${edit}) && document.activeElement === (${edit})`, 'Enter opens and focuses rename');
        assert.deepEqual(await evaluate(`[(${edit}).selectionStart,(${edit}).selectionEnd]`), [
            0,
            'Alpha unique session'.length,
        ]);
        await insert('Discarded draft');
        await key('Escape', 'Escape', 27);
        await wait(`!!(${title}) && document.activeElement === (${title})`, 'Escape restores title focus');
        assert.deepEqual(await evaluate('fixture.renames'), []);

        await key(' ', 'Space', 32, ' ');
        await wait(`!!(${edit}) && document.activeElement === (${edit})`, 'Space opens rename');
        assert.equal(await evaluate(`(${edit}).value`), 'Alpha unique session', 'cancelled draft is discarded');
        await insert('  Renamed via keyboard  ');
        await key('Enter', 'Enter', 13, '\r');
        await wait(`(${title})?.textContent === 'Renamed via keyboard'`, 'committed rename appears');
        assert.deepEqual(await evaluate('fixture.renames'), [['alpha', 'Renamed via keyboard', '/alpha']]);
        assert.equal(await evaluate(`document.activeElement === (${title})`), true);

        await evaluate(`(${title}).click()`);
        await wait(`!!(${edit}) && document.activeElement === (${edit})`, 'single click opens rename');
        await insert('Blurred draft');
        await evaluate(`(${filter}).focus()`);
        await wait(`!!(${title})`, 'blur cancels rename');
        assert.equal(await evaluate(`document.activeElement === (${filter})`), true, 'blur does not steal focus');
        await evaluate(`(${title}).click()`);
        await wait(`!!(${edit}) && document.activeElement === (${edit})`, 'rename reopens');
        assert.equal(await evaluate(`(${edit}).value`), 'Renamed via keyboard');
        await key('Enter', 'Enter', 13, '\r');
        await wait(`!!(${title})`, 'unchanged title closes');
        assert.equal(await evaluate('fixture.renames.length'), 1);

        await evaluate(`(${title}).click()`);
        await wait(`!!(${edit}) && document.activeElement === (${edit})`, 'empty rename draft');
        await insert('   ');
        await key('Enter', 'Enter', 13, '\r');
        await wait(`!!(${title})`, 'empty title closes without a rename');
        assert.equal(await evaluate('fixture.renames.length'), 1);

        await evaluate(`(${title}).click()`);
        await wait(`!!(${edit}) && document.activeElement === (${edit})`, 'edit before a pending action');
        await insert('Must not rename while archiving');
        await evaluate(`fixture.app.set({sessionActions:new Map([['alpha','archive']])})`);
        await wait(`(${title})?.disabled || (${edit})?.disabled`, 'pending action disables the title editor');
        await evaluate(`document.querySelector('.htp-chat__rename')?.requestSubmit()`);
        await wait(`(${title})?.disabled`, 'pending action prevents rename submission');
        await evaluate(`(${title}).click()`);
        assert.equal(await evaluate(`!!(${edit})`), false);
        assert.equal(await evaluate('fixture.renames.length'), 1);
    };

    try {
        await server.listen();
        await window.loadURL(server.resolvedUrls.local[0]);
        window.setContentSize(530, 700);
        await wait('window.innerWidth === 530', 'narrow viewport');
        await wait(`!!(${title}) && !!(${filter})`, 'sidebar and chat ready');
        window.webContents.debugger.attach('1.3');
        await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });

        await testFilter();
        await testTitle();
        assert.deepEqual(externalRequests, [], 'only the loopback fixture was accessed');
        console.log('Session navigation: filtered history and keyboard title rename passed.');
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
        rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        app.exit(process.exitCode ?? 0);
    });
