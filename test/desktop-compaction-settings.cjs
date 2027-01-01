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
const fixture = window.fixture = {requests:[],approvedPaths:[],saved:{workingContextTokens:null,compactionStrategy:'observational',temporaryDirectoryAvailable:true,temporaryDirectoryPath:'/fixture/temp'},generation:0,hold:false,pending:[],failNext:false,loseNextResponse:false,failRead:false,stallNextRead:false,stalledReads:0,abortedReads:0};
// Fake the API reads and persisted settings response. Keep the real
// SettingsView, AppController, store, input validation and React event handling.
fixture.render = () => root.render(React.createElement('div',{'data-generation':++fixture.generation},React.createElement(SettingsView,{app:fixture.app,key:fixture.generation})));
fixture.mount = () => {
    const app = fixture.app = new AppController();
    Object.defineProperty(app,'api',{value:{
    async customizations() {
        return {personalities: [{id: 'fixture-personality', name: 'Fixture personality', description: 'Fixture description', relativePath: 'personalities/fixture.personality.md', scope: 'user'}]};
    },
    async getSettings(signal) {
        if (fixture.failRead) throw new Error('fixture read failure');
        if (fixture.stallNextRead) {
            fixture.stallNextRead = false;
            ++fixture.stalledReads;
            return new Promise((_, reject) => {
                signal.addEventListener('abort', () => {
                    ++fixture.abortedReads;
                    reject(signal.reason);
                }, {once:true});
            });
        }
        return structuredClone(fixture.saved);
    },
    async updateSettings(patch, expectedTemporaryDirectory, signal) {
        fixture.requests.push(structuredClone(patch));
        if (patch.allowTemporaryDirectoryAccess) fixture.approvedPaths.push(expectedTemporaryDirectory);
        if (fixture.failNext) { fixture.failNext = false; throw new Error('fixture save failure'); }
        fixture.saved = {...fixture.saved,...structuredClone(patch)};
        if (fixture.stallNextWrite) {
            fixture.stallNextWrite = false;
            return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once:true}));
        }
        if (fixture.loseNextResponse) { fixture.loseNextResponse = false; throw new Error('fixture lost response'); }
        const snapshot = structuredClone(fixture.saved);
        if (fixture.hold) return new Promise((resolve) => fixture.pending.push(() => resolve(snapshot)));
        return snapshot;
    }}});
    app.set({settings:structuredClone(fixture.saved)});
    fixture.render();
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
    const openCompaction = () =>
        evaluate(
            `Array.from(document.querySelectorAll('[role="tab"]')).find((tab) => tab.textContent.trim() === 'Compaction').click()`,
        );
    const selectSetting = (label, value) =>
        evaluate(
            '(()=>{const select=document.querySelector(' +
                JSON.stringify('[aria-label="' + label + '"]') +
                ');select.value=' +
                JSON.stringify(value) +
                ';select.dispatchEvent(new Event("change",{bubbles:true}));})()',
        );
    const editNumber = (label, value) =>
        evaluate(
            '(()=>{const input=document.querySelector(' +
                JSON.stringify('input[aria-label="' + label + '"]') +
                ');input.focus();input.value=' +
                JSON.stringify(value) +
                ';input.dispatchEvent(new Event("input",{bubbles:true}));input.blur();})()',
        );

    try {
        await server.listen();
        await window.loadURL(server.resolvedUrls.local[0]);
        window.webContents.debugger.attach('1.3');
        await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
        const tablist = '[role="tablist"][aria-label="Settings sections"]';
        await wait(`Boolean(document.querySelector('${tablist}'))`, 'settings tablist');
        const tabState = () =>
            evaluate(`(() => {
            const tabs = [...document.querySelectorAll('${tablist} > [role="tab"]')];
            const selected = tabs.find((tab) => tab.getAttribute('aria-selected') === 'true');
            return {
                labels: tabs.map((tab) => tab.textContent.trim()),
                selected: selected?.textContent.trim(),
                focus: document.activeElement?.textContent.trim(),
                roving: tabs.filter((tab) => tab.tabIndex === 0).map((tab) => tab.textContent.trim()),
                panelsValid: tabs.every((tab) => {
                    const panel = document.getElementById(tab.getAttribute('aria-controls'));
                    return panel?.getAttribute('role') === 'tabpanel'
                        && panel.getAttribute('aria-labelledby') === tab.id
                        && panel.hidden === (tab !== selected);
                }),
            };
        })()`);
        const labels = [
            'Agent',
            'System Prompt',
            'Compaction',
            'Models',
            'Telegram',
            'A2A',
            'Mergery',
            'Workspace & data',
            'Sandboxes',
            'Interface',
        ];
        const tabKey = (key) =>
            evaluate(`(() => {
            const selected = document.querySelector('${tablist} > [aria-selected="true"]');
            selected.focus();
            selected.dispatchEvent(new KeyboardEvent('keydown', {key: ${JSON.stringify(key)}, bubbles: true}));
        })()`);

        for (const [key, label] of [
            ['ArrowLeft', 'Interface'],
            ['ArrowRight', 'Agent'],
            ['End', 'Interface'],
            ['Home', 'Agent'],
            ['ArrowRight', 'System Prompt'],
        ]) {
            await tabKey(key);
            await wait(
                `document.querySelector('${tablist} > [aria-selected="true"]')?.textContent.trim() === ${JSON.stringify(label)}`,
                'keyboard-selected tab ' + label,
            );
            assert.deepEqual(await tabState(), {
                labels,
                selected: label,
                focus: label,
                roving: [label],
                panelsValid: true,
            });
        }

        await wait(
            'Boolean(document.querySelector(\'[aria-label="Personality"] option[value="fixture-personality"]\'))',
            'system prompt tab read',
        );
        await evaluate(`(() => {
            const prompt = document.querySelector('[aria-label="Base system prompt"]');
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(prompt,'Unsaved tab draft');
            prompt.dispatchEvent(new Event('input',{bubbles:true}));
        })()`);
        await tabKey('ArrowRight');
        await wait(
            `document.querySelector('${tablist} > [aria-selected="true"]')?.textContent.trim() === 'Compaction'`,
            'left system prompt tab',
        );
        await tabKey('ArrowLeft');
        await wait(
            `document.querySelector('${tablist} > [aria-selected="true"]')?.textContent.trim() === 'System Prompt'`,
            'returned to system prompt tab',
        );
        assert.equal(
            await evaluate('document.querySelector(\'[aria-label="Base system prompt"]\').value'),
            'Unsaved tab draft',
        );
        assert.deepEqual(
            await evaluate('fixture.requests'),
            [],
            'Tab navigation must not persist an unsaved prompt draft',
        );
        await evaluate('fixture.mount()');
        await wait(`Boolean(document.querySelector('[data-generation="2"]'))`, 'fresh settings for original test');

        await openCompaction();
        await wait(`Boolean(${mode})`, 'initial settings');
        assert.equal(await evaluate(`${mode}.value`), 'auto');
        assert.equal(await evaluate(`Boolean(${budget})`), false);
        assert.deepEqual(await evaluate('fixture.requests'), []);
        assert.equal(
            await evaluate(`Boolean(document.querySelector('[aria-label="Compaction threshold percentage"]'))`),
            true,
        );
        assert.equal(await evaluate('document.body.innerText.includes("Observer model")'), true);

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

        const beforeReopen = await evaluate('fixture.generation');
        await evaluate('fixture.mount()');
        await wait(
            `Number(document.querySelector('[data-generation]').dataset.generation) > ${beforeReopen}`,
            'reopened settings',
        );
        await openCompaction();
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
        await selectSetting('Compaction strategy', 'pi');
        await wait('fixture.app.state.settings.compactionStrategy === "pi"', 'Pi strategy');
        assert.equal(
            await evaluate(`document.querySelector('[aria-label="Compaction reserve tokens"]').value`),
            '16384',
        );
        assert.equal(await evaluate(`document.querySelector('[aria-label="Keep recent tokens"]').value`), '20000');
        await editNumber('Compaction reserve tokens', '0');
        await wait('fixture.app.state.settings.compactionReserveTokens === 0', 'zero reserve boundary');
        await selectSetting('Compaction strategy', 'codex');
        await wait('fixture.app.state.settings.compactionStrategy === "codex"', 'Codex strategy');
        assert.equal(
            await evaluate(`document.querySelector('[aria-label="Compaction reserve tokens"]') === null`),
            true,
        );
        await selectSetting('Codex compaction trigger mode', 'custom');
        await wait('fixture.app.state.settings.compactionCodexMaxTokens === 32768', 'custom Codex trigger');
        await editNumber('Codex compaction max tokens', '25000');
        await wait('fixture.app.state.settings.compactionCodexMaxTokens === 25000', 'saved Codex trigger');
        await editNumber('Keep recent user tokens', '0');
        await wait('fixture.app.state.settings.compactionCodexKeepUserTokens === 0', 'Codex user-token boundary');
        await selectSetting('Codex compaction trigger mode', 'auto');
        await wait('fixture.app.state.settings.compactionCodexMaxTokens === null', 'automatic Codex trigger');
        await selectSetting('Compaction strategy', 'observational');
        await wait(
            'fixture.app.state.settings.compactionStrategy === "observational"',
            'Observational Memory strategy',
        );
        assert.equal(
            await evaluate(`document.querySelector('[aria-label="Observe attachments"]').value`),
            'sdk-default',
        );
        await selectSetting('Observe attachments', 'true');
        await wait('fixture.app.state.settings.compactionObserveAttachments === true', 'forced attachment observation');
        await selectSetting('Observe attachments', 'false');
        await wait(
            'fixture.app.state.settings.compactionObserveAttachments === false',
            'disabled attachment observation',
        );
        await selectSetting('Observe attachments', 'auto');
        await wait(
            'fixture.app.state.settings.compactionObserveAttachments === "auto"',
            'automatic attachment observation',
        );
        await selectSetting('Observe attachments', 'sdk-default');
        await wait(
            'fixture.app.state.settings.compactionObserveAttachments === "sdk-default"',
            'native attachment default',
        );
        await selectSetting('Messages before observation tokens mode', 'custom');
        await wait('fixture.app.state.settings.compactionMessageTokens === 30000', 'custom observation threshold');
        assert.equal(
            await evaluate(`document.querySelector('[aria-label="Compaction threshold percentage"]') === null`),
            true,
        );
        await editNumber('Messages before observation tokens', '31000');
        await wait('fixture.app.state.settings.compactionMessageTokens === 31000', 'saved observation threshold');
        await selectSetting('Messages before observation tokens mode', 'auto');
        await wait('fixture.app.state.settings.compactionMessageTokens === null', 'automatic observation threshold');
        assert.equal(
            await evaluate(`document.querySelector('[aria-label="Compaction threshold percentage"]') !== null`),
            true,
        );
        assert.equal(
            await evaluate('fixture.app.state.settings.compactionReserveTokens'),
            0,
            'Inactive Pi values must be preserved',
        );
        assert.equal(
            await evaluate('fixture.app.state.settings.compactionCodexKeepUserTokens'),
            0,
            'Inactive Codex values must be preserved',
        );
        await selectSetting('Compaction strategy', 'pi');
        await wait('fixture.app.state.settings.compactionStrategy === "pi"', 'restored Pi strategy');
        assert.equal(await evaluate(`document.querySelector('[aria-label="Compaction reserve tokens"]').value`), '0');

        assert.equal(
            await evaluate('fixture.app.state.toasts.some((toast) => toast.kind === "error")'),
            false,
            'Settings saves must not surface errors',
        );
        await selectSetting('Working context mode', 'custom');
        await wait(
            'fixture.app.state.settings.workingContextTokens === 60000',
            'custom budget before concurrent writes',
        );
        await evaluate('fixture.hold = true');
        await editNumber('Fallback context window', '18000');
        await editNumber('Working context budget', '47000');
        await wait('fixture.pending.length === 2', 'two delayed settings responses');
        await evaluate('fixture.pending.splice(1,1)[0]()');
        await evaluate('fixture.pending.splice(0,1)[0]()');
        await wait(
            'fixture.app.state.settings.compactionContextTokens === 18000 && fixture.app.state.settings.workingContextTokens === 47000',
            'merged concurrent settings',
        );
        assert.equal(await evaluate('fixture.app.state.settings.compactionStrategy'), 'pi');
        assert.equal(await evaluate('fixture.app.state.settings.compactionReserveTokens'), 0);
        assert.equal(await evaluate('fixture.app.state.toasts.some((toast) => toast.kind === "error")'), false);
        await evaluate('fixture.hold = true');
        await editNumber('Fallback context window', '19000');
        await wait('fixture.pending.length === 1', 'earlier pending save');
        await evaluate('fixture.hold = false; fixture.failNext = true');
        await editNumber('Fallback context window', '20000');
        await wait('fixture.app.state.toasts.some((toast) => toast.kind === "error")', 'latest save failure');
        assert.equal(
            await evaluate('fixture.app.state.settings.compactionContextTokens'),
            18000,
            'A failed latest save must not appear persisted',
        );
        await evaluate('fixture.pending.splice(0,1)[0]()');
        await wait(
            'fixture.app.state.settings.compactionContextTokens === 19000',
            'earlier acknowledged save reconciliation',
        );
        assert.equal(await evaluate('fixture.saved.compactionContextTokens'), 19000);

        await evaluate(`{
            fixture.app.set({workspaces:[{path:'/fixture/workspace',name:'Fixture'}]});
            Array.from(document.querySelectorAll('[role="tab"]'))
                .find((tab) => tab.textContent.trim() === 'Workspace & data').click();
            fixture.hold = true;
        }`);
        const tempSwitch = `document.querySelector('[aria-label="Allow access to the system temporary directory"]')`;
        await wait(`${tempSwitch}?.disabled === false`, 'temporary directory switch confirmed by the runtime');
        assert.equal(
            await evaluate(`document.querySelector('[aria-label="System temporary directory path"]').textContent`),
            '/fixture/temp',
        );
        await evaluate(`{
            const path = document.querySelector('[aria-label="External folder path"]');
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(path,'/fixture/external');
            path.dispatchEvent(new Event('input',{bubbles:true}));
        }`);
        await wait(
            `Array.from(document.querySelectorAll('button')).find((button) => button.textContent === 'Add folder')?.disabled === false`,
            'external folder form ready',
        );
        await evaluate(
            `Array.from(document.querySelectorAll('button')).find((button) => button.textContent === 'Add folder').click()`,
        );
        await wait('fixture.pending.length === 1', 'pending folder grant');
        await evaluate(`${tempSwitch}.click()`);
        await wait('fixture.pending.length === 2', 'pending temporary directory toggle');
        assert.equal(await evaluate('fixture.approvedPaths.at(-1)'), '/fixture/temp');
        await evaluate('fixture.pending.splice(1,1)[0]()');
        await wait(`${tempSwitch}.checked`, 'temporary directory enabled');
        await evaluate('fixture.pending.splice(0,1)[0]()');
        await wait(
            `fixture.app.state.settings.externalFolderGrants?.[0]?.path === '/fixture/external'`,
            'external folder grant saved',
        );
        assert.equal(await evaluate('fixture.app.state.settings.allowTemporaryDirectoryAccess'), true);
        assert.equal(
            await evaluate(`${tempSwitch}.checked`),
            true,
            'A delayed folder response must preserve the switch',
        );

        const openTab = (label) =>
            evaluate(
                `Array.from(document.querySelectorAll('[role="tab"]')).find((tab) => tab.textContent.trim() === ${JSON.stringify(label)}).click()`,
            );

        await evaluate(`fixture.hold = false; ${tempSwitch}.click()`);
        await wait(`!${tempSwitch}.checked && !${tempSwitch}.disabled`, 'temporary access disabled');
        await openTab('System Prompt');
        await wait(
            'Boolean(document.querySelector(\'[aria-label="Personality"] option[value="fixture-personality"]\'))',
            'discovered personality option',
        );
        const promptLayout = await evaluate(`(() => {
            const base = document.querySelector('[aria-label="Base system prompt"]');
            const title = base.nextElementSibling;
            const text = document.querySelector('[aria-label="Always-on instructions text"]');
            const details = text.closest('details');
            details.open = true;
            const label = details.previousElementSibling.querySelector('.htp-settings__label');
            const summary = details.querySelector('summary');
            const code = details.querySelector('code');
            const restore = details.querySelector('button');
            const result = {
                separatesSections: title.getBoundingClientRect().top - base.getBoundingClientRect().bottom > 12,
                emphasizesLabel: parseFloat(getComputedStyle(label).fontSize) > parseFloat(getComputedStyle(summary).fontSize),
                clearsHint: text.getBoundingClientRect().top - code.getBoundingClientRect().bottom > 4,
                clearsRestore: restore.getBoundingClientRect().top - text.getBoundingClientRect().bottom > 4,
            };
            details.open = false;
            return result;
        })()`);

        assert.deepEqual(promptLayout, {
            separatesSections: true,
            emphasizesLabel: true,
            clearsHint: true,
            clearsRestore: true,
        });
        await selectSetting('Personality', 'fixture-personality');
        await evaluate('document.querySelector(\'[aria-label="Tool efficiency"]\').click()');
        const grouped = await evaluate(`(() => {
            const delegation = document.querySelector('[aria-label="Delegation guidance text"]');
            const explorer = document.querySelector('[aria-label="Explorer guidance"]');
            const tools = document.querySelector('[aria-label="Tool guidance text"]').closest('details');
            if (!tools.contains(delegation) || !tools.contains(explorer)) return false;
            tools.open = true;
            delegation.closest('details').open = true;
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(delegation, 'Delegate independent checks.');
            delegation.dispatchEvent(new Event('input', {bubbles: true}));
            explorer.click();
            return true;
        })()`);

        assert.equal(grouped, true);
        await evaluate(`{
            const progress = document.querySelector('[aria-label="Progress guidance text"]');
            progress.closest('details').open = true;
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(progress,'Report milestones.');
            progress.dispatchEvent(new Event('input',{bubbles:true}));
        }`);
        await evaluate(`{
            fixture.hold = true;
            const prompt = document.querySelector('[aria-label="Base system prompt"]');
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(prompt,'Updated fixture prompt');
            prompt.dispatchEvent(new Event('input',{bubbles:true}));
        }`);
        const savePrompt = `Array.from(document.querySelectorAll('button')).find((button) => button.textContent.trim() === 'Save prompt')`;
        await wait(`${savePrompt}.disabled === false`, 'system prompt ready to save');
        await evaluate(`${savePrompt}.click()`);
        await wait('fixture.pending.length === 1', 'pending system-prompt save');
        await openTab('Workspace & data');
        await evaluate(`${tempSwitch}.click()`);
        await wait('fixture.pending.length === 2', 'pending temporary access save');
        await evaluate('fixture.pending.splice(1,1)[0]()');
        await wait(
            `${tempSwitch}.checked && !${tempSwitch}.disabled`,
            'temporary access enabled before prompt response',
        );
        await evaluate('fixture.pending.splice(0,1)[0]()');
        await wait('fixture.app.state.settings.systemPrompt === "Updated fixture prompt"', 'system prompt saved');
        assert.equal(await evaluate('fixture.app.state.settings.personalityId'), 'fixture-personality');
        assert.deepEqual(await evaluate('fixture.app.state.settings.disabledSystemPromptSections'), [
            'toolEfficiency',
            'explorer',
        ]);
        assert.deepEqual(await evaluate('fixture.app.state.settings.systemPromptSectionText'), {
            delegation: 'Delegate independent checks.',
            progress: 'Report milestones.',
        });
        assert.equal(await evaluate('fixture.app.state.settings.allowTemporaryDirectoryAccess'), true);

        await evaluate(`fixture.hold = false; ${tempSwitch}.click()`);
        await wait(
            `!${tempSwitch}.checked && !${tempSwitch}.disabled`,
            'temporary access disabled before lost response',
        );
        await evaluate(`fixture.loseNextResponse = true; ${tempSwitch}.click()`);
        await wait(`${tempSwitch}.checked && !${tempSwitch}.disabled`, 'read reconciles the lost enable response');
        await evaluate(`fixture.loseNextResponse = true; fixture.failRead = true; ${tempSwitch}.click()`);
        const tempLabel = `${tempSwitch}.closest('label').textContent.trim()`;
        await wait(`${tempSwitch}.disabled && ${tempLabel} === 'Access unknown'`, 'failed read leaves access unknown');
        assert.equal(await evaluate('fixture.saved.allowTemporaryDirectoryAccess'), false);
        await evaluate('fixture.failRead = false');
        await wait(
            `!${tempSwitch}.checked && !${tempSwitch}.disabled`,
            'poll reconciles access after the read recovers',
        );
        await evaluate(`fixture.loseNextResponse = true; fixture.failRead = true; ${tempSwitch}.click()`);
        await wait(`${tempSwitch}.disabled && ${tempLabel} === 'Access unknown'`, 'lost enable leaves access unknown');
        assert.equal(await evaluate('fixture.saved.allowTemporaryDirectoryAccess'), true);
        const generation = await evaluate('fixture.generation');
        await evaluate('fixture.render()');
        await wait(
            `Number(document.querySelector('[data-generation]').dataset.generation) > ${generation}`,
            'settings remounted',
        );
        await openTab('Workspace & data');
        await wait(
            `${tempSwitch}.disabled && ${tempLabel} === 'Access unknown'`,
            'reopened settings require a fresh read',
        );
        await evaluate('fixture.failRead = false');
        await wait(`${tempSwitch}.checked && !${tempSwitch}.disabled`, 'reopened settings reconcile saved access');

        await evaluate('fixture.stallNextRead = true');
        await wait('fixture.stalledReads === 1', 'stalled availability read');
        await openTab('Agent');
        await wait('fixture.abortedReads === 1', 'leaving workspace settings cancels its request');
        await openTab('Workspace & data');
        await evaluate('fixture.stallNextRead = true');
        await wait('fixture.stalledReads === 2', 'second stalled availability read');
        await evaluate('fixture.saved.temporaryDirectoryAvailable = false');
        await wait('fixture.abortedReads === 2', 'stalled availability request timed out');
        await wait(`${tempLabel} === 'Host access suspended'`, 'poll resumed after the timeout');
        await evaluate('fixture.saved.temporaryDirectoryAvailable = true');
        await wait(`${tempLabel} === 'On'`, 'poll reports recovered directory');
        await evaluate(`${tempSwitch}.click()`);
        await wait(
            `!${tempSwitch}.checked && !${tempSwitch}.disabled`,
            'temporary access disabled after polling checks',
        );

        await evaluate(`${tempSwitch}.click()`);
        await wait(
            `${tempSwitch}.checked && !${tempSwitch}.disabled`,
            'temporary access enabled for availability check',
        );
        await evaluate('fixture.saved.temporaryDirectoryAvailable = false');
        await wait(
            `${tempLabel} === 'Host access suspended' && ${tempSwitch}.checked && !${tempSwitch}.disabled`,
            'poll reports unavailable host directory but permits disabling access',
        );
        await evaluate('fixture.saved.temporaryDirectoryAvailable = true');
        await wait(`${tempLabel} === 'On'`, 'poll reports recovered directory');

        await evaluate(`fixture.stallNextWrite = true; ${tempSwitch}.click()`);
        await wait(`fixture.saved.allowTemporaryDirectoryAccess === false`, 'stalled save reached the runtime');
        await wait(
            `!${tempSwitch}.checked && !${tempSwitch}.disabled`,
            'timed-out save reconciled the committed setting',
        );

        await evaluate(`fixture.app.set({models: [
            {id: 'mock/alternate', provider: 'mock', modelName: 'alternate',
                displayName: 'Fixture title model', hasApiKey: true, useCount: 0},
        ]})`);
        await openTab('Models');
        const titleSection = `[...document.querySelectorAll('.htp-settings__section')]
            .find((section) => section.querySelector('h3')?.textContent === 'Chat titles')`;
        const titlePicker = `${titleSection}?.querySelector('.htp-model-picker button')`;
        await wait(`${titlePicker}?.textContent.includes('Use conversation model')`, 'default title model');
        await evaluate(`${titlePicker}.click()`);
        const titleChoice = `[...document.querySelectorAll('[role="menuitem"]')]
            .find((item) => item.textContent.includes('Fixture title model'))`;

        await wait(`!!(${titleChoice})`, 'title model option');
        await evaluate(`${titleChoice}.click()`);
        await wait(`${titlePicker}?.textContent.includes('Fixture title model')`, 'selected title model');
        assert.equal(await evaluate('fixture.saved.titleModelId'), 'mock/alternate');
        await evaluate(`[...${titleSection}.querySelectorAll('button')]
            .find((button) => button.textContent.trim() === 'Use conversation model').click()`);
        await wait(`${titlePicker}?.textContent.includes('Use conversation model')`, 'cleared title model');
        assert.equal(await evaluate('fixture.saved.titleModelId'), null);

        // A request coordinator is shared across ordinary setting panels. Resolve
        // different fields from different tabs in reverse order without losing either.
        await openTab('Agent');
        await evaluate('fixture.hold = true');
        await evaluate(`(() => {
            const author = document.querySelector('[aria-label="Commit co-author"]');
            author.focus();
            author.value = 'Fixture Author <fixture@example.invalid>';
            author.blur();
        })()`);
        await wait('fixture.pending.length === 1', 'pending agent setting save');
        await openTab('Interface');
        await evaluate(`document.querySelector('[aria-label="Copy on selection"]').click()`);
        await wait('fixture.pending.length === 2', 'pending interface setting save');
        await evaluate('fixture.pending.splice(1,1)[0]()');
        await evaluate('fixture.pending.splice(0,1)[0]()');
        await wait(
            'fixture.app.state.settings.gitCoAuthor === "Fixture Author <fixture@example.invalid>" && fixture.app.state.settings.terminalCopyOnSelection === true',
            'cross-tab saves merged',
        );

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
