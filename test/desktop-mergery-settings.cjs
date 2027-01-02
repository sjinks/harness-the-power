const assert = require('node:assert/strict');
const console = require('node:console');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { performance } = require('node:perf_hooks');
const process = require('node:process');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow } = require('electron');

const profile = mkdtempSync(join(tmpdir(), 'htp-mergery-settings-'));
app.setPath('userData', profile);

const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { MergerySettings } from '/src/renderer/components/MergerySettings.tsx';
import '/src/renderer/app.css';

const pairing = {
    id: 'fixture-pairing', agent: 'Mergery fixture', space: 'Fixture space',
    state: 'paused', enabled: false, readers: [], workspacePath: '/fixture/a',
    modeId: 'agent:only-a', modelId: '', instructions: '', assignmentPrompt: '',
    autoApprove: false, autoPublish: false,
};
const fixture = window.fixture = {
    pairing, requests: [], saves: [],
};
window.htp = {
    async mergery(action) {
        if (action.type === 'configure') {
            fixture.saves.push(structuredClone(action.preferences));
            fixture.pairing = {...fixture.pairing, ...action.preferences};
        }
        return { globalInstructions: '', pairings: [fixture.pairing] };
    },
};
const app = {
    state: { defaultModelId: undefined, sessions: [] },
    loadModels() {},
    loadModelRouters() {},
    api: {
        modes(path) {
            return new Promise((resolve) => fixture.requests.push({path: path ?? 'global', resolve}));
        },
    },
};
const modes = (id, name) => [
    { id: 'agent-router', name: 'Router only', kind: 'builtin' },
    { id, name, kind: 'custom-agent' },
];
fixture.resolve = (index, id, name) => fixture.requests[index].resolve(modes(id, name));
const workspaces = [
    { path: '/fixture/a', name: 'Project A', controllerId: 'a', trusted: true },
    { path: '/fixture/b', name: 'Project B', controllerId: 'b', trusted: true },
    { path: '/fixture/untrusted', name: 'Untrusted', controllerId: 'untrusted', trusted: false },
];
const root = createRoot(document.getElementById('root'));
fixture.render = (targets = workspaces) =>
    root.render(React.createElement(MergerySettings, { app, workspaces: targets, models: [], routers: [] }));
fixture.workspaces = workspaces;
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
                name: 'mergery-settings-fixture',
                resolveId(id) {
                    if (id === '/__fixture.js') return '\0mergery-settings-fixture.js';
                },
                load(id) {
                    if (id === '\0mergery-settings-fixture.js') return entry;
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
        width: 900,
        height: 850,
        webPreferences: { backgroundThrottling: false },
    });
    const evaluate = (code) => window.webContents.executeJavaScript(code);
    const wait = async (code, label) => {
        const start = performance.now();

        while (!(await evaluate(`Boolean(${code})`))) {
            if (performance.now() - start > 10000) throw new Error('Timed out waiting for ' + label);
            await delay(50);
        }
    };
    const workspace = 'document.querySelector(\'select[name="workspace"]\')';
    const mode = 'document.querySelector(\'select[name="mode"]\')';
    const options = `Array.from(${mode}.options, ({value, textContent}) => [value, textContent.trim()])`;
    const select = (selector, value) =>
        evaluate(`(() => { const element = ${selector}; element.value = ${JSON.stringify(value)};
            element.dispatchEvent(new Event('change', {bubbles: true})); })()`);
    const save = () =>
        evaluate(
            `Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Save agent settings').click()`,
        );
    const builtins = [
        ['ask', 'Ask'],
        ['build', 'Agent'],
        ['plan', 'Plan'],
        ['review', 'Review'],
    ];

    try {
        await server.listen();
        await window.loadURL(server.resolvedUrls.local[0]);
        await wait(`${mode} && fixture.requests.length === 1`, 'initial saved custom agent request');
        assert.equal(await evaluate('fixture.requests[0].path'), '/fixture/a');
        assert.equal(await evaluate('fixture.pairing.modeId'), 'agent:only-a');
        assert.equal(await evaluate(`${mode}.value`), '');
        assert.match(await evaluate(`${mode}.selectedOptions[0].textContent`), /Loading saved agent agent:only-a/);
        assert.equal(
            await evaluate(`Array.from(${workspace}.options).some(o => o.value === '/fixture/untrusted')`),
            false,
        );

        // Switch to B before A finishes. A late response must never populate B.
        await select(workspace, '/fixture/b');
        await wait('fixture.requests.length === 2', 'second workspace request');
        assert.equal(await evaluate('fixture.requests[1].path'), '/fixture/b');
        await evaluate("fixture.resolve(1, 'agent:only-b', 'Only B')");
        await wait(`${mode}.querySelector('option[value="agent:only-b"]')`, 'B custom agent');
        assert.equal(await evaluate(`${mode}.value`), 'ask');
        assert.deepEqual(await evaluate(options), [...builtins, ['agent:only-b', 'Only B']]);
        await evaluate("fixture.resolve(0, 'agent:only-a', 'Only A')");
        await delay(150);
        assert.deepEqual(await evaluate(options), [...builtins, ['agent:only-b', 'Only B']]);
        await select(mode, 'agent:only-b');
        await save();
        await wait('fixture.saves.length === 1 && fixture.requests.length === 3', 'saved selection and remount');
        assert.equal(await evaluate('fixture.saves[0].modeId'), 'agent:only-b');
        assert.equal(await evaluate('fixture.saves[0].workspacePath'), '/fixture/b');
        await evaluate("fixture.resolve(2, 'agent:only-b', 'Only B')");
        await wait(`${mode}.value === 'agent:only-b'`, 'saved custom selection restored');
        assert.equal(await evaluate(`${mode}.selectedOptions[0].textContent`), 'Only B');

        // Same controller ID after reopening is not proof that the old catalog is fresh.
        await evaluate("fixture.render(fixture.workspaces.filter(w => w.path !== '/fixture/b'))");
        await wait(`${mode}.selectedOptions[0].textContent.includes('unavailable')`, 'closed target');
        await evaluate('fixture.render()');
        await wait('fixture.requests.length === 4', 'reopened workspace request');
        assert.equal(await evaluate(`${mode}.value`), '');
        assert.match(await evaluate(`${mode}.selectedOptions[0].textContent`), /Loading saved agent/);
        await evaluate("fixture.resolve(3, 'agent:only-b', 'Updated B')");
        await wait(`${mode}.value === 'agent:only-b'`, 'reopened updated agent');
        assert.equal(await evaluate(`${mode}.selectedOptions[0].textContent`), 'Updated B');

        // A missing saved agent remains identifiable, but cannot silently save Ask.
        await evaluate("fixture.pairing = {...fixture.pairing, modeId: 'agent:removed'}");
        await wait('fixture.requests.length === 5', 'removed-agent status revision');
        await evaluate("fixture.resolve(4, 'agent:only-b', 'Only B')");
        await wait(`${mode}.selectedOptions[0].textContent.includes('unavailable')`, 'unavailable saved agent');
        assert.match(await evaluate(`${mode}.selectedOptions[0].textContent`), /agent:removed/);
        await save();
        await delay(100);
        assert.equal(await evaluate('fixture.saves.length'), 1);
        assert.equal(await evaluate('fixture.pairing.modeId'), 'agent:removed');

        // Quick Chat and private Scratch use the global-only agent catalog.
        await select(workspace, '');
        await wait('fixture.requests.length === 6', 'Quick Chat catalog');
        assert.equal(await evaluate('fixture.requests[5].path'), 'global');
        await evaluate("fixture.resolve(5, 'agent:global', 'Global agent')");
        await wait(`${mode}.querySelector('option[value="agent:global"]')`, 'global custom agent');
        assert.deepEqual(await evaluate(options), [...builtins, ['agent:global', 'Global agent']]);
        await select(workspace, 'mergery:scratch');
        await wait('fixture.requests.length === 7', 'Scratch catalog');
        assert.equal(await evaluate('fixture.requests[6].path'), 'global');
        await evaluate("fixture.resolve(6, 'agent:global', 'Global agent')");
        await wait(`${mode}.querySelector('option[value="agent:global"]')`, 'Scratch global custom agent');
        assert.deepEqual(await evaluate(options), [...builtins, ['agent:global', 'Global agent']]);
        console.log('Mergery custom agents: workspace scope, stale response, saved and unavailable modes passed.');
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
