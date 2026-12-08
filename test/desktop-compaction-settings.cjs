const assert = require('node:assert/strict');
const console = require('node:console');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { performance } = require('node:perf_hooks');
const process = require('node:process');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow } = require('electron');

const profile = mkdtempSync(join(tmpdir(), 'htp-compaction-settings-'));
app.setPath('userData', profile);
const entry = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {SettingsView} from '/src/renderer/components/SettingsView.tsx';
import {AppController} from '/src/renderer/state/controller.ts';
import '/src/renderer/app.css';

const root = createRoot(document.getElementById('root'));
const fixture = window.fixture = {requests:[],saved:{workingContextTokens:null},generation:0};
// Fake only the settings transport and its persisted response. Keep the real
// SettingsView, AppController, store, input validation and React event handling.
fixture.mount = () => {
    const app = fixture.app = new AppController();
    Object.defineProperty(app,'api',{value:{async updateSettings(patch) {
        fixture.requests.push(structuredClone(patch));
        fixture.saved = {...fixture.saved,...structuredClone(patch)};
        return structuredClone(fixture.saved);
    }}});
    app.set({settings:structuredClone(fixture.saved)});
    root.render(React.createElement('div',{'data-generation':++fixture.generation},React.createElement(SettingsView,{app,key:fixture.generation})));
};
fixture.mount();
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
                name: 'compaction-settings-fixture',
                resolveId(id) {
                    if (id === '/__fixture.js') return '\0compaction-settings-fixture.js';
                },
                load(id) {
                    if (id === '\0compaction-settings-fixture.js') return entry;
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
        width: 1000,
        height: 900,
        webPreferences: { backgroundThrottling: false },
    });
    window.webContents.on('console-message', (event) => console.error(event.message));
    const evaluate = (code) => window.webContents.executeJavaScript(code);
    const wait = async (code, label) => {
        const start = performance.now();
        while (!(await evaluate(code))) {
            if (performance.now() - start > 10000) throw new Error('Timed out waiting for ' + label);
            await delay(10);
        }
    };
    const mode = 'document.querySelector(\'[aria-label="Working context mode"]\')';
    const budget = 'document.querySelector(\'input[aria-label="Working context budget"]\')';
    const selectMode = (value) =>
        evaluate(`{
            const select = ${mode};
            select.value = ${JSON.stringify(value)};
            select.dispatchEvent(new Event('change',{bubbles:true}));
        }`);
    const editBudget = (value) =>
        evaluate(`{
            const input = ${budget};
            input.focus();
            input.value = ${JSON.stringify(value)};
            input.dispatchEvent(new Event('input',{bubbles:true}));
            input.blur();
        }`);

    try {
        await server.listen();
        await window.loadURL(server.resolvedUrls.local[0]);
        window.webContents.debugger.attach('1.3');
        await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
        await wait(`Boolean(${mode})`, 'initial settings');
        assert.equal(await evaluate(`${mode}.value`), 'auto');
        assert.equal(await evaluate(`Boolean(${budget})`), false);
        assert.deepEqual(await evaluate('fixture.requests'), []);

        await selectMode('custom');
        await wait(`${mode}.value === 'custom' && ${budget}?.value === '60000'`, 'custom budget');
        assert.deepEqual(await evaluate('fixture.requests'), [{ workingContextTokens: 60000 }]);
        assert.equal(await evaluate('fixture.app.state.settings.workingContextTokens'), 60000);

        await editBudget('45000');
        await wait('fixture.app.state.settings.workingContextTokens === 45000', 'saved custom budget');
        assert.equal(await evaluate(`${budget}.value`), '45000');
        assert.deepEqual(await evaluate('fixture.requests'), [
            { workingContextTokens: 60000 },
            { workingContextTokens: 45000 },
        ]);

        for (const invalid of ['', '1023', '10000001', '45000.5']) {
            await editBudget(invalid);
            assert.equal(
                await evaluate(`${budget}.value`),
                '45000',
                `Invalid ${JSON.stringify(invalid)} must restore the saved value`,
            );
            assert.equal(await evaluate('fixture.app.state.settings.workingContextTokens'), 45000);
            assert.equal(await evaluate('fixture.requests.length'), 2, 'Invalid edits must not be persisted');
        }

        await evaluate('fixture.mount()');
        await wait('Boolean(document.querySelector("[data-generation=\\"2\\"]"))', 'reopened settings');
        assert.equal(await evaluate(`${mode}.value`), 'custom');
        assert.equal(await evaluate(`${budget}.value`), '45000');
        assert.equal(
            await evaluate('fixture.requests.length'),
            2,
            'Rendering a saved custom budget must not write it again',
        );

        await selectMode('auto');
        await wait(`${mode}.value === 'auto' && !${budget}`, 'restored Auto');
        assert.equal(await evaluate('fixture.app.state.settings.workingContextTokens'), null);
        assert.equal(await evaluate('fixture.saved.workingContextTokens'), null);
        assert.deepEqual(await evaluate('fixture.requests'), [
            { workingContextTokens: 60000 },
            { workingContextTokens: 45000 },
            { workingContextTokens: null },
        ]);
        console.log(
            'Working context settings: Auto, custom default and saved value, invalid edits, reopening and restoring Auto passed.',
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
