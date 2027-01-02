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
let view = { workspacePath: '', instructions: [], skills: [], agents: [], personalities: [], modelRouters: [], modelRouterIssues: [],
    mcpServers: [], lspServers: [], hooks: [], hookIssues: [], toolListing: { ok: false, reason: 'failed', detail: 'Fixture' } };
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
            const tab = (text) => [...document.querySelectorAll('[role="tab"]')].find((node) => node.textContent.startsWith(text));
            const switchTab = async (text) => {
                tab(text).click();
                await wait(() => tab(text).getAttribute('aria-selected') === 'true');
            };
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
            check(document.querySelector('[name="switching"]').value === 'false', 'new router default is not fixed');
            field('switching', 'true');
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
            await switchTab('Instructions');
            check(!document.querySelector('form')?.checkVisibility(), 'router editor remains visible in another section');
            await switchTab('Model Routers');
            await wait(() => document.querySelector('form')?.checkVisibility());
            check(document.querySelector('[name="filename"]').value === 'daily', 'tab switch lost the new filename');
            check(document.querySelector('[name="display-name"]').value === 'Daily router', 'tab switch lost typed fields');
            check(document.querySelector('[name="switching"]').value === 'true', 'tab switch lost automatic mode');
            check(document.querySelector('[name="route-1-models"]')?.value === 'mock/alternate\\nmock/scripted', 'tab switch lost an added route');
            check(document.querySelector('fieldset fieldset input').name === 'route-1-name', 'tab switch lost route ordering');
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
            const routerLink = [...document.querySelectorAll('.htp-router-link')].find((item) => item.textContent.includes('Daily router'));
            check(routerLink, 'saved router name is not an edit target');
            check(!routerLink.querySelector('div'), 'router edit button contains non-phrasing content');
            routerLink.click();
            await wait(() => document.querySelector('[name="display-name"]'));
            check(!document.querySelector('[name="filename"]'), 'editing must not rename identity');
            check(document.querySelector('[name="switching"]').value === 'true', 'automatic mode not retained when reopening');
            check(document.querySelector('[name="route-0-name"]').value === 'quick', 'route order was not retained');
            check(document.querySelector('[name="route-0-models"]').value === 'mock/alternate\\nmock/scripted', 'model preference order was not retained');
            field('display-name', 'Updated daily router');
            field('description', 'Unsaved edited description');
            field('route-0-guidance', 'Keep this route edit');
            await switchTab('Agents');
            check(!document.querySelector('form')?.checkVisibility(), 'existing router editor remains visible in another section');
            await switchTab('Model Routers');
            await wait(() => document.querySelector('form')?.checkVisibility());
            check(document.querySelector('[name="display-name"]').value === 'Updated daily router', 'tab switch reset an existing router');
            check(document.querySelector('[name="description"]').value === 'Unsaved edited description', 'tab switch lost edited metadata');
            check(document.querySelector('[name="route-0-guidance"]').value === 'Keep this route edit', 'tab switch lost edited route guidance');
            button('Save router').click();
            await wait(() => document.querySelector('form').getAttribute('aria-busy') === 'true');
            button('New').click();
            await wait(() => button('Model router (personal)'));
            button('Model router (personal)').click();
            await wait(() => document.querySelector('[name="filename"]'));
            field('filename', 'next');
            field('display-name', 'Keep this new draft');
            window.fixture.resolveSave();
            await wait(() => window.fixture.app.state.modelRouters[0]?.displayName === 'Updated daily router');
            check(document.querySelector('[name="display-name"]')?.value === 'Keep this new draft', 'an old save closed the replacement editor');
            check(document.querySelector('[name="filename"]').value === 'next', 'an old save lost the new filename');
            check(document.querySelector('form').getAttribute('aria-busy') === 'false', 'the new editor inherited pending state');

            field('route-0-name', 'only');
            field('route-0-models', 'mock/scripted');
            button('Save router').click();
            await wait(() => document.querySelector('form').getAttribute('aria-busy') === 'true');
            button('New').click();
            await wait(() => button('Model router (personal)'));
            button('Model router (personal)').click();
            await wait(() => document.querySelector('form').getAttribute('aria-busy') === 'false');
            check(document.querySelector('[name="filename"]').value === '', 'New did not start a fresh editor session');
            field('filename', 'replacement');
            field('display-name', 'Newest draft');
            window.fixture.resolveSave();
            await wait(() => window.fixture.app.state.modelRouters[0]?.displayName === 'Keep this new draft');
            check(document.querySelector('[name="display-name"]')?.value === 'Newest draft', 'a new-router save closed another new-router editor');
            button('Cancel').click();
            await wait(() => !document.querySelector('form'));
            return { requests: window.fixture.requests, routerCount: window.fixture.app.state.modelRouters.length };
        })()`);

        assert.equal(result.routerCount, 1);
        assert.equal(result.requests.length, 4);
        assert.equal(result.requests[2].path, '/personal/.agents/model-routers/daily.model-router.yaml');
        assert.equal(result.requests[3].name, 'next');
        assert.equal(result.requests[2].document.description, 'Unsaved edited description');
        assert.equal(result.requests[2].expected.switching, true);
        assert.equal(result.requests[2].document.switching, true);
        assert.equal(result.requests[0].document.switching, true);
        assert.equal(result.requests[3].document.switching, false);
        assert.equal(result.requests[2].document.routes[0].guidance, 'Keep this route edit');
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
