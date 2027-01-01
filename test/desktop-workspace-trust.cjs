const assert = require('node:assert/strict');
const console = require('node:console');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { performance } = require('node:perf_hooks');
const process = require('node:process');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow } = require('electron');

const profile = mkdtempSync(join(tmpdir(), 'htp-workspace-trust-'));
app.setPath('userData', profile);

const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { Sidebar } from '/src/renderer/components/Sidebar.tsx';
import { initialState } from '/src/renderer/state/app.ts';
import { Store } from '/src/renderer/state/store.ts';

const fixture = window.fixture = { calls: [], refreshes: 0, errors: [], rejectTrust: false };
const workspaces = [
    { path: '/work/untrusted empty', trusted: false, trustReasons: [] },
    { path: '/work/untrusted-reasons', trusted: false, trustReasons: ['MCP servers', 'environment variables'] },
    { path: '/work/trusted-empty', trusted: true, trustReasons: [] },
    { path: '/work/trusted-reasons', trusted: true, trustReasons: ['MCP servers'] },
];
const store = new Store({ ...initialState(), phase: 'ready', workspaces });
// Only transport/controller effects are synthetic: use the real Sidebar, dropdowns and store.
// Keep backend trust separate until refresh, without executing any workspace customizations.
let backendWorkspaces = workspaces;
const controller = {
    store,
    api: {
        async trustWorkspace(path, trusted) {
            fixture.calls.push([path, trusted]);
            if (fixture.rejectTrust) throw new Error('Trust transport unavailable');
            backendWorkspaces = backendWorkspaces.map((workspace) =>
                workspace.path === path ? { ...workspace, trusted } : workspace);
        },
    },
    async refreshWorkspaces() {
        fixture.refreshes++;
        store.set({ workspaces: backendWorkspaces });
    },
    fail(error, context) { fixture.errors.push({ message: error.message, context }); },
};
createRoot(document.getElementById('root')).render(React.createElement(Sidebar, { app: controller }));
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
                name: 'workspace-trust-fixture',
                resolveId(id) {
                    if (id === '/__fixture.js') return '\0workspace-trust-fixture.js';
                },
                load(id) {
                    if (id === '\0workspace-trust-fixture.js') return entry;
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
    const window = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
    const evaluate = (code) => window.webContents.executeJavaScript(code);
    const wait = async (condition, label) => {
        const start = performance.now();

        while (!(await evaluate(condition))) {
            if (performance.now() - start > 10_000) throw new Error('Timed out waiting for ' + label);
            await delay(10);
        }
    };
    const group = (path) =>
        `[...document.querySelectorAll('section')].find((section) => [...section.querySelectorAll('[title]')].some((item) => item.title === ${JSON.stringify(path)}))`;
    const trustButton = (path) =>
        `[...${group(path)}.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Trust this workspace')`;
    const menuItems = `[...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent.trim())`;
    const openMenu = async (path) => {
        await evaluate(`${group(path)}.querySelector('button[title="Workspace actions"]').click()`);
        await wait(`Boolean(document.querySelector('[role="menu"]'))`, 'workspace menu');
    };
    const closeMenu = async () => {
        await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
        await wait(`!document.querySelector('[role="menu"]')`, 'closed workspace menu');
    };

    try {
        await server.listen();
        await window.loadURL(server.resolvedUrls.local[0]);
        await wait(`document.querySelectorAll('button[title="Workspace actions"]').length === 4`, 'workspace groups');

        // The full trust/reasons matrix catches reason-dependent affordance gating in either direction.
        for (const path of ['/work/untrusted empty', '/work/untrusted-reasons']) {
            assert.equal(
                await evaluate(`Boolean(${trustButton(path)})`),
                true,
                `${path} needs an explicit trust action`,
            );
            await openMenu(path);
            assert.equal((await evaluate(menuItems)).includes('Stop trusting this workspace'), false);
            await closeMenu();
        }

        for (const path of ['/work/trusted-empty', '/work/trusted-reasons']) {
            assert.equal(await evaluate(`Boolean(${trustButton(path)})`), false, `${path} must not offer trust`);
            await openMenu(path);
            const items = await evaluate(menuItems);
            assert.equal(items.includes('Stop trusting this workspace'), true);
            assert.equal(items.includes('Trust this workspace'), false);
            await closeMenu();
        }

        const reasonTooltip = await evaluate(`${trustButton('/work/untrusted-reasons')}.title`);
        assert.match(reasonTooltip, /MCP servers/);
        assert.match(reasonTooltip, /environment variables/);
        const genericTooltip = await evaluate(`${trustButton('/work/untrusted empty')}.title`);
        assert.match(genericTooltip, /trust/i);
        assert.match(genericTooltip, /workspace|folder/i);
        assert.doesNotMatch(genericTooltip, /has\s*[.,;]/, 'empty reasons must not produce a broken reason list');

        // A rejected request must reach app.fail, not refresh or remove the available action.
        await evaluate(`fixture.rejectTrust = true; ${trustButton('/work/untrusted empty')}.click()`);
        await wait('fixture.errors.length === 1', 'trust failure');
        assert.deepEqual(await evaluate('fixture.calls'), [['/work/untrusted empty', true]]);
        assert.deepEqual(await evaluate('fixture.errors'), [
            { message: 'Trust transport unavailable', context: 'Trusting the workspace' },
        ]);
        assert.equal(await evaluate('fixture.refreshes'), 0);
        assert.equal(await evaluate(`Boolean(${trustButton('/work/untrusted empty')})`), true);

        // Success must refresh the store and remove trust from the rendered workspace.
        await evaluate(`fixture.rejectTrust = false; ${trustButton('/work/untrusted empty')}.click()`);
        await wait(`!${trustButton('/work/untrusted empty')}`, 'trusted workspace UI after refresh');
        assert.deepEqual(await evaluate('fixture.calls'), [
            ['/work/untrusted empty', true],
            ['/work/untrusted empty', true],
        ]);
        assert.equal(await evaluate('fixture.refreshes'), 1);
        await openMenu('/work/untrusted empty');
        assert.equal((await evaluate(menuItems)).includes('Stop trusting this workspace'), true);
        assert.equal((await evaluate(menuItems)).includes('Trust this workspace'), false);
        await closeMenu();

        // Preserve the inverse action and its exact path/false argument and refresh behavior.
        await openMenu('/work/trusted-reasons');
        await evaluate(
            `[...document.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent.trim() === 'Stop trusting this workspace').click()`,
        );
        await wait(`Boolean(${trustButton('/work/trusted-reasons')})`, 'untrusted workspace UI after refresh');
        assert.deepEqual(await evaluate('fixture.calls'), [
            ['/work/untrusted empty', true],
            ['/work/untrusted empty', true],
            ['/work/trusted-reasons', false],
        ]);
        assert.equal(await evaluate('fixture.refreshes'), 2);
        assert.equal(await evaluate('fixture.errors.length'), 1);
        console.log('Workspace trust: trust/reasons matrix, tooltips, refresh, failure and inverse action passed.');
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
