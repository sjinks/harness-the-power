const assert = require('node:assert/strict');
const console = require('node:console');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { performance } = require('node:perf_hooks');
const process = require('node:process');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow } = require('electron');

const profile = mkdtempSync(join(tmpdir(), 'htp-a2a-settings-'));
app.setPath('userData', profile);

const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { A2aSettings } from '/src/renderer/components/A2aSettings.tsx';

// Exercise the real form with synthetic settings and customization transports.
const fixture = window.fixture = { publications: [], errors: [], issuanceCalls: [], failSettings: false, workspaces: [
    { path: '/initial', name: 'Initial', trusted: true },
] };
const settings = {
    enabled: false, requireAuthentication: true, status: 'off', publications: [], callers: [],
};
const controller = {
    api: {
        async a2aSettings() {
            if (fixture.failSettings) throw new Error('Settings unavailable');
            return settings;
        },
        issueA2aCaller(payload) {
            fixture.issuanceCalls.push(payload);
            return new Promise((resolve, reject) => {
                fixture.resolveIssuance = resolve;
                fixture.rejectIssuance = () => reject(new Error('Issuance unavailable'));
            });
        },
        async customizations() {
            return { agents: [
                { id: 'reviewer', name: 'Reviewer' },
                { id: 'disabled', name: 'Disabled', disabledByUser: true },
                { id: 'broken', name: 'Broken', error: 'Invalid configuration' },
            ] };
        },
        async publishA2aAgent(payload) {
            fixture.publications.push(payload);
            settings.publications = [{ ...payload }];
            return settings;
        },
    },
    fail(error) { fixture.errors.push(String(error)); },
};
const root = createRoot(document.getElementById('root'));
const otherController = { ...controller };
fixture.render = (otherApp = false) => root.render(React.createElement(A2aSettings, {
    app: otherApp ? otherController : controller, workspaces: fixture.workspaces,
}));
fixture.navigateAway = () => root.render(React.createElement('div', { id: 'other-tab' }, 'Other tab'));
fixture.render();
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
                name: 'a2a-settings-fixture',
                resolveId(id) {
                    if (id === '/__fixture.js') return '\0a2a-settings-fixture.js';
                },
                load(id) {
                    if (id === '\0a2a-settings-fixture.js') return entry;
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
    const control = (label) =>
        `[...document.querySelectorAll('label')].find((item) => item.firstChild.textContent.trim() === ${JSON.stringify(label)})?.querySelector('input, select')`;
    const workspace = control('Trusted workspace');
    const agent = control('HtP agent');
    const options = (select) => `[...${select}.options].map((option) => option.value)`;
    const setValue = (label, value) =>
        evaluate(`{
            const element = ${control(label)};
            const prototype = element.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
            Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, ${JSON.stringify(value)});
            element.dispatchEvent(new Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
        }`);
    const publish = () => evaluate(`document.querySelector('[aria-label="Published agents"] form').requestSubmit()`);

    try {
        await server.listen();
        await window.loadURL(server.resolvedUrls.local[0]);
        await wait(`${workspace}?.options.length === 2`, 'initial workspace choices');
        assert.deepEqual(await evaluate(options(workspace)), ['', '/initial']);

        // Keep the mounted form and its draft while the parent supplies newly opened workspaces.
        await setValue('Agent ID', 'published-reviewer');
        await setValue('Published name', 'Published reviewer');
        await evaluate(`fixture.workspaces = [...fixture.workspaces,
            { path: '/opened', name: 'Opened', trusted: true },
            { path: '/untrusted', name: 'Untrusted', trusted: false },
            { path: '/unnamed', name: '  ', trusted: true },
        ]; fixture.render();`);
        await wait(`${workspace}.options.length === 3`, 'live workspace choices');
        assert.deepEqual(await evaluate(options(workspace)), ['', '/initial', '/opened']);
        assert.equal(await evaluate(`${control('Agent ID')}.value`), 'published-reviewer');

        await setValue('Trusted workspace', '/opened');
        await wait(`${agent} && !${agent}.disabled`, 'available HtP agents');
        assert.deepEqual(await evaluate(options(agent)), ['', 'reviewer']);
        await setValue('HtP agent', 'reviewer');
        await publish();
        await wait('fixture.publications.length === 1', 'agent-specific publication');
        assert.deepEqual(await evaluate('fixture.publications[0]'), {
            id: 'published-reviewer',
            name: 'Published reviewer',
            workspacePath: '/opened',
            internalAgentId: 'reviewer',
        });
        await wait(`!${workspace}.disabled`, 'publication completion');

        await setValue('HtP agent', '');
        await publish();
        await wait('fixture.publications.length === 2', 'workspace-default publication');
        assert.deepEqual(await evaluate('fixture.publications[1]'), {
            id: 'published-reviewer',
            name: 'Published reviewer',
            workspacePath: '/opened',
        });
        await wait(`!${workspace}.disabled`, 'default publication completion');

        // A workspace change must not carry a selected agent into the new workspace.
        await setValue('HtP agent', 'reviewer');
        await setValue('Trusted workspace', '/initial');
        await wait(`${agent} && !${agent}.disabled`, 'new workspace agents');
        assert.equal(await evaluate(`${agent}.value`), '');
        await publish();
        await wait('fixture.publications.length === 3', 'publication after workspace change');
        assert.deepEqual(await evaluate('fixture.publications[2]'), {
            id: 'published-reviewer',
            name: 'Published reviewer',
            workspacePath: '/initial',
        });
        assert.deepEqual(await evaluate('fixture.errors'), []);
        const callerForm = `document.querySelector('[aria-label="Callers"] form')`;
        const tokenPanel = `document.querySelector('.htp-a2a-token')`;
        const createCaller = () => evaluate(`${callerForm}.requestSubmit()`);
        const navigateAway = async () => {
            await evaluate('fixture.navigateAway()');
            await wait(`document.getElementById('other-tab') !== null`, 'settings unmount');
        };
        const remount = async () => {
            await evaluate('fixture.render()');
            await wait(`${callerForm} !== null`, 'settings remount');
        };
        const fillCaller = async () => {
            await setValue('Caller name', 'Fixture caller');
            await evaluate(`${callerForm}.querySelector('input[type="checkbox"]').click()`);
        };
        const dismissToken = async () => {
            await evaluate(`${tokenPanel}.querySelector('button').click()`);
            await wait(`${tokenPanel} === null`, 'token dismissal');
        };

        // Deferred transport makes navigation and response ordering deterministic.
        await fillCaller();
        await createCaller();
        await wait('fixture.issuanceCalls.length === 1', 'pending issuance');
        assert.deepEqual(await evaluate('fixture.issuanceCalls[0]'), {
            name: 'Fixture caller',
            agentIds: ['published-reviewer'],
        });
        await navigateAway();
        await remount();
        assert.equal(
            await evaluate(`${callerForm}.querySelector('fieldset').disabled`),
            true,
            'pending issuance must remain disabled after navigation',
        );
        // Bypass disabled controls to verify the handler guards duplicate submissions too.
        await evaluate(`${callerForm}.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))`);
        assert.equal(await evaluate('fixture.issuanceCalls.length'), 1);
        await navigateAway();
        await evaluate('fixture.render(true)');
        await wait(`${callerForm} !== null`, 'distinct app settings');
        assert.equal(
            await evaluate(`${callerForm}.querySelector('fieldset').disabled`),
            false,
            'another app must not inherit pending issuance',
        );
        await navigateAway();
        await evaluate(`fixture.failSettings = true; fixture.resolveIssuance({ token: 'fixture-navigation-token' })`);
        await wait('fixture.errors.length === 1', 'post-issuance refresh failure');
        await evaluate('fixture.render()');
        await wait(`${tokenPanel} !== null`, 'token recovery without settings');
        assert.equal(await evaluate(`${tokenPanel}.querySelector('code').textContent`), 'fixture-navigation-token');
        await wait('fixture.errors.length === 2', 'remount settings failure');

        await evaluate('fixture.failSettings = false');
        await navigateAway();
        await remount();
        assert.equal(await evaluate(`${tokenPanel}.querySelector('code').textContent`), 'fixture-navigation-token');
        await fillCaller();
        await createCaller();
        assert.equal(await evaluate('fixture.issuanceCalls.length'), 1, 'undismissed token must not be overwritten');
        await dismissToken();
        await navigateAway();
        await remount();
        assert.equal(await evaluate(`${tokenPanel} === null`), true, 'dismissal must survive remount');

        // A rejected issuance must release the app-lifetime guard, including while unmounted.
        await fillCaller();
        await createCaller();
        await wait('fixture.issuanceCalls.length === 2', 'second issuance');
        await navigateAway();
        await evaluate('fixture.rejectIssuance()');
        await wait('fixture.errors.length === 3', 'issuance failure');
        await remount();
        assert.equal(await evaluate(`${callerForm}.querySelector('fieldset').disabled`), false);
        assert.equal(await evaluate(`${tokenPanel} === null`), true);
        await fillCaller();
        await createCaller();
        await wait('fixture.issuanceCalls.length === 3', 'manual retry');
        await evaluate(`fixture.resolveIssuance({ token: 'fixture-retry-token' })`);
        await wait(`${tokenPanel} !== null`, 'retry token');
        assert.equal(await evaluate(`${tokenPanel}.querySelector('code').textContent`), 'fixture-retry-token');
        await navigateAway();
        await evaluate('fixture.render(true)');
        await wait(`${callerForm} !== null`, 'distinct app without token');
        assert.equal(await evaluate(`${tokenPanel} === null`), true, 'another app must not receive the token');
        assert.equal(await evaluate(`${callerForm}.querySelector('fieldset').disabled`), false);
        await navigateAway();
        await remount();
        assert.equal(
            await evaluate(`${tokenPanel}.querySelector('code').textContent`),
            'fixture-retry-token',
            'switching apps must preserve the originating app token',
        );
        await dismissToken();
        assert.deepEqual(await evaluate('fixture.errors'), [
            'Error: Settings unavailable',
            'Error: Settings unavailable',
            'Error: Issuance unavailable',
        ]);
        console.log(
            'A2A settings: publications, pending navigation, token recovery/dismissal, and failure/retry passed.',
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
        rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        app.exit(process.exitCode ?? 0);
    });
