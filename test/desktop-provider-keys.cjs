const assert = require('node:assert/strict');
const console = require('node:console');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { performance } = require('node:perf_hooks');
const process = require('node:process');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow } = require('electron');

const profile = mkdtempSync(join(tmpdir(), 'htp-provider-keys-'));
app.setPath('userData', profile);
const entry = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {SettingsView} from '/src/renderer/components/SettingsView.tsx';
import {AppController} from '/src/renderer/state/controller.ts';
import {Api} from '/src/renderer/api/client.ts';
const fixture = window.fixture = {savedProviders:[]};
// Fake the desktop credential transport only; render the real settings and store.
window.htp = {
    providerKeys: async () => ({available:true,savedProviders:fixture.savedProviders}),
    chatGpt: async (action) => {
        if (action === 'sign-in') {
            return new Promise((resolve, reject) => { fixture.rejectSignIn = reject; });
        }
        return {accounts:[]};
    },
    onChatGptChanged: () => () => {},
};
fixture.app = new AppController();
fixture.modelsFile = '{"models":{}}';
Object.defineProperty(fixture.app, 'api', {value: new Api({serverUrl: location.origin, token: 'fixture'})});
const fetchOriginal = window.fetch;
window.fetch = async (url, options) => {
    if (url !== location.origin + '/htp/settings/model-capabilities') return fetchOriginal(url, options);
    if (options.method === 'GET') return Response.json({text: fixture.modelsFile});
    const {text, expectedText} = JSON.parse(options.body);
    if (expectedText !== fixture.modelsFile) {
        return Response.json({error: 'models.json changed on disk. Reload it before saving.'}, {status: 409});
    }
    JSON.parse(text);
    fixture.modelsFile = text;
    return Response.json({text});
};
fixture.app.set({settings:{classifierModelId:null},models:[],classifierModels:[
    {id:'typesafe-ai/jev-latest',displayName:'Jev',configured:true},
]});
createRoot(document.getElementById('root')).render(React.createElement(SettingsView,{app:fixture.app}));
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
                name: 'provider-keys-fixture',
                resolveId(id) {
                    if (id === '/__fixture.js') return '\0provider-keys-fixture.js';
                },
                load(id) {
                    if (id === '\0provider-keys-fixture.js') return entry;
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
    const wait = async (code, label) => {
        const start = performance.now();

        while (!(await evaluate(code))) {
            if (performance.now() - start > 10000) throw new Error('Timed out waiting for ' + label);
            await delay(10);
        }
    };
    const select = 'document.querySelector(\'[aria-label="API key provider"]\')';
    const label = 'document.querySelector(\'.htp-provider-keys [role="status"]\')?.textContent';
    const selectProvider = async (provider) => {
        await evaluate(`{
            const select = ${select};
            select.value = ${JSON.stringify(provider)};
            select.dispatchEvent(new Event('change',{bubbles:true}));
        }`);
        await wait(`${select}.value === ${JSON.stringify(provider)}`, 'selected provider');
    };

    try {
        await server.listen();
        await window.loadURL(server.resolvedUrls.local[0]);
        await wait('Boolean(document.querySelector(\'[role="tab"]\'))', 'settings');
        await evaluate(`[...document.querySelectorAll('[role="tab"]')].find(tab=>tab.textContent==='Models').click()`);
        const editor = 'document.querySelector(\'[aria-label="models.json"]\')';
        const save =
            '[...document.querySelectorAll("button")].find(button => button.textContent === "Save models.json")';
        const edit = (text) =>
            evaluate(`{
            const editor = ${editor};
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(editor, ${JSON.stringify(text)});
            editor.dispatchEvent(new Event('input', {bubbles:true}));
        }`);

        await wait(`${editor}?.value === '{"models":{}}'`, 'model capability editor');
        await edit('{');
        await wait(`!${save}?.disabled`, 'edited JSON');
        await evaluate(`${save}.click()`);
        await wait(
            `${editor}.value === '{' && Boolean(${editor}.parentElement.querySelector('[role="alert"]'))`,
            'rejected edit remains editable',
        );
        const override = '{"models":{"openai/fixture":{"contextWindowTokens":32768}}}';
        await edit(override);
        await evaluate(`${save}.click()`);
        await wait(
            `${editor}.parentElement.querySelector('[role="status"]')?.textContent === 'Saved models.json'`,
            'saved JSON acknowledgment',
        );
        assert.equal(await evaluate('fixture.modelsFile'), override);
        const localEdit = '{"models":{"openai/fixture":{"contextWindowTokens":65536}}}';
        const externalEdit = '{"models":{"openai/fixture":{"contextWindowTokens":16384}}}';
        await edit(localEdit);
        await evaluate(`fixture.modelsFile = ${JSON.stringify(externalEdit)}`);
        await evaluate(`${save}.click()`);
        await wait(
            `${editor}.parentElement.querySelector('[role="alert"]')?.textContent.includes('changed on disk')`,
            'conflict notice',
        );
        assert.equal(await evaluate(`${editor}.value`), localEdit);
        await evaluate(
            `[...document.querySelectorAll('button')].find(button => button.textContent === 'Discard edits and reload').click()`,
        );
        await wait(`${editor}.value === ${JSON.stringify(externalEdit)}`, 'reloaded disk contents');
        await wait(`${select} && !${select}.disabled`, 'credential status');
        await selectProvider('typesafe-ai');
        await wait(`${label} === 'Using global environment or app .env'`, 'classifier-only credential label');
        assert.equal(await evaluate(label), 'Using global environment or app .env');

        await evaluate('fixture.app.set({classifierModels:[]})');
        await wait(`${label} === 'No API key'`, 'missing classifier catalog');
        assert.equal(await evaluate(label), 'No API key');
        await evaluate(`fixture.app.set({classifierModels:[
            {id:'typesafe-ai/jev-latest',displayName:'Jev',configured:false},
            {id:'google/gemini-decision-1',displayName:'Gemini',configured:true},
        ]})`);
        await selectProvider('google');
        await wait(`${label} === 'Using global environment or app .env'`, 'Google classifier credential');
        await selectProvider('typesafe-ai');
        await wait(`${label} === 'No API key'`, 'unconfigured provider isolation');
        assert.equal(await evaluate(label), 'No API key');

        // Availability is aggregated across chat entries; the first entry may lack credentials.
        await evaluate(`fixture.app.set({models:[
            {id:'openai/first',provider:'openai',hasApiKey:false},
            {id:'openai/second',provider:'openai',hasApiKey:true},
        ]})`);
        await selectProvider('openai');
        await wait(`${label} === 'Using global environment or app .env'`, 'chat credentials');
        assert.equal(await evaluate(label), 'Using global environment or app .env');

        await evaluate(`{
            fixture.savedProviders = ['google'];
            [...document.querySelectorAll('[role="tab"]')].find(tab=>tab.textContent==='Agent').click();
        }`);
        await wait(
            'document.querySelector(\'[role="tab"][aria-selected="true"]\')?.textContent === "Agent"',
            'Agent tab',
        );
        await evaluate(`[...document.querySelectorAll('[role="tab"]')].find(tab=>tab.textContent==='Models').click()`);
        await selectProvider('google');
        await wait(`${label} === 'Saved securely'`, 'saved credential precedence');
        assert.equal(await evaluate(label), 'Saved securely');

        // The transport is controlled so sign-in rejection can be delivered before or after cancellation.
        const signIn = 'document.querySelector("[data-oai-siwc-button]")';
        const cancel =
            '[...document.querySelectorAll(".htp-chatgpt-settings button")].find(button => button.textContent.trim() === "Cancel")';

        await wait(`Boolean(${signIn})`, 'ChatGPT sign-in button');
        await evaluate(`${signIn}.click()`);
        await wait(`Boolean(${cancel})`, 'pending ChatGPT sign-in');
        await evaluate('fixture.rejectSignIn(new Error("visible sign-in failure"))');
        await wait(
            'document.querySelector(".htp-chatgpt-settings").textContent.includes("visible sign-in failure")',
            'sign-in failure',
        );
        await wait(`${signIn} && !${signIn}.disabled`, 'sign-in to finish');

        await evaluate(`${signIn}.click()`);
        await wait(`Boolean(${cancel})`, 'second pending ChatGPT sign-in');
        await evaluate(`${cancel}.click()`);
        await evaluate('fixture.rejectSignIn(new Error("cancelled sign-in failure"))');
        await wait(`Boolean(${signIn})`, 'cancelled sign-in to finish');
        assert.equal(
            await evaluate(
                'document.querySelector(".htp-chatgpt-settings").textContent.includes("cancelled sign-in failure")',
            ),
            false,
        );
        console.log('Provider credentials: classifier-only, missing, unrelated, chat and saved-key labels passed.');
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
