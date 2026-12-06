// Run with: node_modules/.bin/electron --no-sandbox --ozone-platform=headless --disable-gpu test/desktop-model-router-editor.cjs
const assert = require('node:assert/strict');
const console = require('node:console');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { app, BrowserWindow } = require('electron');

const profile = mkdtempSync(join(tmpdir(), 'htp-router-ui-'));
app.setPath('userData', profile);
const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { CustomizationsView } from '/src/renderer/components/CustomizationsView.tsx';
import { AppController } from '/src/renderer/state/controller.ts';
import '/src/renderer/app.css';
const app = new AppController();
let view = { instructions: [], skills: [], agents: [], modelRouters: [], modelRouterIssues: [],
    mcpServers: [], lspServers: [], hooks: [], toolListing: { ok: false } };
const fixture = window.fixture = { app, requests: [], pending: [], refreshes: 0 };
// Only the HTTP boundary is replaced. The real editor, validation, store, refresh and table run unchanged.
Object.defineProperty(app, 'api', { value: {
    saveModelRouter(request) {
        fixture.requests.push(request);
        return new Promise((resolve, reject) => fixture.pending.push({ resolve, reject }));
    },
    async refreshWorkspace() { fixture.refreshes++; },
    async customizations() { return view; },
    async modelRouters() { return { routers: view.modelRouters, issues: [] }; },
} });
fixture.resolveSave = () => {
    const request = fixture.requests.at(-1);
    const doc = request.document;
    const path = '/personal/.agents/model-routers/daily.model-router.yaml';
    view = { ...view, modelRouters: [{ id: 'router:daily', path, relativePath: '~/.agents/model-routers/daily.model-router.yaml',
        displayName: doc['display-name'], description: doc.description, guidance: doc.guidance, switching: doc.switching,
        routes: doc.routes.map(({model, ...route}) => ({...route, models: Array.isArray(model) ? model : [model]})) }] };
    fixture.pending.at(-1).resolve({ path });
};
app.set({ customizations: view });
createRoot(document.getElementById('root')).render(React.createElement(CustomizationsView, { app }));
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
                name: 'router-editor-fixture',
                resolveId(id) {
                    if (id === '/__router_fixture.tsx') return '\0router-fixture.tsx';
                },
                load(id) {
                    if (id === '\0router-fixture.tsx') return entry;
                },
                configureServer(server) {
                    server.middlewares.use((req, res, next) => {
                        if (req.url !== '/') return next();
                        res.setHeader('Content-Type', 'text/html');
                        res.end('<div id="root"></div><script type="module" src="/__router_fixture.tsx"></script>');
                    });
                },
            },
        ],
    });
    const window = new BrowserWindow({ show: false, width: 1000, height: 900 });
    window.webContents.on('console-message', (event) => console.error(event.message));
    try {
        await server.listen();
        await window.loadURL(server.resolvedUrls.local[0]);
        const result = await window.webContents.executeJavaScript(`(async () => {
            const wait = (predicate) => new Promise((resolve, reject) => {
                const check = () => { if (predicate()) { clearTimeout(timer); observer.disconnect(); resolve(); } };
                const observer = new MutationObserver(check);
                const timer = setTimeout(() => { observer.disconnect(); reject(new Error('UI condition did not settle: ' + document.body.innerText)); }, 10000);
                observer.observe(document.body, { childList: true, subtree: true, attributes: true });
                check();
            });
            const button = (text) => [...document.querySelectorAll('button')].find((node) => node.textContent.trim() === text);
            const field = (name, value) => { document.querySelector('[name="' + name + '"]').value = value; };
            const check = (condition, message) => { if (!condition) throw new Error(message); };
            await wait(() => button('New'));
            button('New').click();
            await wait(() => button('Model router (personal)'));
            button('Model router (personal)').click();
            await wait(() => document.querySelector('form[aria-label="Model router editor"]'));
            button('Cancel').click();
            await wait(() => button('New model router'));
            check(document.body.textContent.includes('No valid model routers discovered.'), 'missing empty state');
            button('New model router').click();
            await wait(() => document.querySelector('[name="filename"]'));
            field('filename', 'daily');
            field('display-name', 'Daily router');
            field('route-0-name', 'main');
            field('route-0-models', 'mock/scripted');
            field('route-0-when', 'Implementation');
            button('Add route').click();
            await wait(() => document.querySelector('[name="route-1-name"]'));
            field('route-1-name', 'main');
            field('route-1-models', 'mock/alternate\\nmock/scripted');
            field('route-1-when', 'Quick questions');
            field('route-1-examples', JSON.stringify([['First', 'Second'].join(String.fromCharCode(10)), '']));
            button('Save router').click();
            await wait(() => document.querySelector('[role="alert"]'));
            check(document.querySelector('[role="alert"]').textContent.includes('Duplicate route name'), 'missing actionable validation');
            check(window.fixture.requests.length === 0, 'invalid form reached persistence');
            field('route-1-name', 'quick');
            const up = [...document.querySelectorAll('button')].filter((node) => node.textContent === 'Move route up');
            up[1].click();
            await wait(() => document.querySelector('fieldset fieldset [name="route-1-name"]') === document.querySelector('fieldset fieldset input'));
            button('Save router').click();
            await wait(() => document.querySelector('form').getAttribute('aria-busy') === 'true');
            document.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            check(window.fixture.requests.length === 1, 'duplicate pending save');
            check(document.querySelector('fieldset').disabled, 'pending controls remain editable');
            window.fixture.pending[0].reject(new Error('The router changed since it was opened. Reload before saving.'));
            await wait(() => document.querySelector('[role="alert"]')?.textContent.includes('changed since'));
            check(!button('Save router').disabled, 'failure prevents retry');
            check(document.querySelector('[name="display-name"]').value === 'Daily router', 'failure lost the draft');
            button('Save router').click();
            await wait(() => document.querySelector('form').getAttribute('aria-busy') === 'true');
            window.fixture.resolveSave();
            await wait(() => !document.querySelector('form') && document.body.textContent.includes('Daily router'));
            check(window.fixture.app.state.modelRouters[0]?.displayName === 'Daily router', 'picker was not refreshed');
            check(window.fixture.refreshes === 1, 'customizations were not refreshed');
            button('Edit router').click();
            await wait(() => document.querySelector('[name="display-name"]'));
            check(!document.querySelector('[name="filename"]'), 'editing must not rename identity');
            check(document.querySelector('[name="route-0-name"]').value === 'quick', 'route order was not retained');
            check(document.querySelector('[name="route-0-models"]').value === 'mock/alternate\\nmock/scripted', 'model preference order was not retained');
            button('Cancel').click();
            await wait(() => !document.querySelector('form'));
            return { requests: window.fixture.requests, routerCount: window.fixture.app.state.modelRouters.length };
        })()`);
        assert.equal(result.routerCount, 1);
        assert.equal(result.requests.length, 2);
        assert.equal(result.requests[0].name, 'daily');
        assert.deepEqual(
            result.requests[1].document.routes.map((route) => route.name),
            ['quick', 'main'],
        );
        assert.deepEqual(result.requests[1].document.routes[0].model, ['mock/alternate', 'mock/scripted']);
        assert.deepEqual(result.requests[1].document.routes[0].examples, ['First\nSecond', '']);
        console.log(
            'Router management UI: creation, validation, ordering, pending state, failure/retry, refresh and edit/cancel passed.',
        );
    } finally {
        window.destroy();
        await server.close();
    }
}

function finish(code) {
    rmSync(profile, { recursive: true, force: true });
    app.exit(code);
}

run().then(
    () => finish(0),
    (error) => {
        console.error(error);
        finish(1);
    },
);
