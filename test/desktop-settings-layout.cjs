const assert = require('node:assert/strict');
const console = require('node:console');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { performance } = require('node:perf_hooks');
const process = require('node:process');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow } = require('electron');

const profile = mkdtempSync(join(tmpdir(), 'htp-settings-layout-'));
app.setPath('userData', profile);

const entry = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {SettingsView} from '/src/renderer/components/SettingsView.tsx';
import {Dropdown, DropdownItem} from '/src/renderer/components/ui.tsx';
import {AppController} from '/src/renderer/state/controller.ts';
import '@fontsource-variable/dm-sans';
import '@fontsource/rajdhani/latin-500.css';
import '@fontsource/rajdhani/latin-600.css';
import '@fontsource/rajdhani/latin-700.css';
import '@fontsource/exo-2/latin-400.css';
import '@fontsource/exo-2/latin-500.css';
import '@fontsource/exo-2/latin-600.css';
import '@fontsource/jetbrains-mono/latin-400.css';
import 'cybercore-css/dist/cybercore.min.css';
import '/src/renderer/app.css';

const root = createRoot(document.getElementById('root'));
const path = '/home/fixture/projects/a-very-long-workspace-name-that-should-wrap-in-a-narrow-window';
const other = '/home/fixture/projects/another-workspace';
const sandbox = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'Node development',
  image: 'node:22-slim',
  mounts: [{source:'/fixture/cache',target:'/cache',readOnly:true}],
  env: {NODE_ENV:'development'},
  cpus: 2,
  memoryMiB: 512,
  pidsLimit: 128
};
const fixture = window.fixture = {
  path, other, sandbox, requests: [], mountReads: {telegram:0,a2a:0,routers:0},
  saved: {workingContextTokens:null,compactionStrategy:'observational',
    temporaryDirectoryAvailable:true,temporaryDirectoryPath:'/fixture/temp',
    dockerSandboxes:{profiles:[sandbox],assignments:[{workspacePath:path,profileId:sandbox.id}]}}
};
const controller = new AppController();
Object.defineProperty(controller,'api',{value:{
  async getSettings() { return structuredClone(fixture.saved); },
  async models() { return {models:[],modes:[]}; },
  async modelRouters() { fixture.mountReads.routers++; return {routers:[],issues:[]}; },
  async telegramSettings() {
    fixture.mountReads.telegram++;
    return {enabled:false,senderIds:[],workspacePath:'',scratchWorkspacePath:'/fixture/scratch',
      modeId:'ask',tokenConfigured:false,status:'off'};
  },
  async a2aSettings() {
    fixture.mountReads.a2a++;
    return {enabled:false,requireAuthentication:true,status:'off',publications:[],callers:[]};
  },
  async updateSettings(patch) {
    fixture.requests.push(structuredClone(patch));
    if (fixture.rejectNext) {
      fixture.rejectNext = false;
      throw new Error('Fixture storage error');
    }
    fixture.saved = {...fixture.saved,...structuredClone(patch)};
    return structuredClone(fixture.saved);
  }
}});
controller.set({settings:structuredClone(fixture.saved),workspaces:[{path,name:'Project with a descriptive workspace name'},{path:other,name:'Another workspace'}]});
root.render(React.createElement('div',{className:'htp-main__pane',style:{height:'100%'}},
  React.createElement(SettingsView,{app:controller})));
fixture.seedAssignments = (count) => {
  const assignments = [
    {workspacePath:path,profileId:sandbox.id},
    ...Array.from({length:count},(_,index)=>({workspacePath:'/fixture/assignment-'+index,profileId:sandbox.id}))
  ];
  fixture.saved.dockerSandboxes = {...fixture.saved.dockerSandboxes,assignments};
  controller.set({settings:structuredClone(fixture.saved)});
};
fixture.enableRuntime = () => controller.set({runtime:{name:'fixture',version:'fixture',
  pid:1,dataDir:'/fixture/data',homeDir:'/fixture',copilotHome:'/fixture/copilot',userName:'Fixture',
  providers:[],ollama:{url:'http://localhost',reachable:false},workspaces:[],recentWorkspaces:[]}});
fixture.mountDropdown = () => root.render(React.createElement(Dropdown,{label:'Fixture menu'},
  (close)=>React.createElement(DropdownItem,{onSelect:()=>{fixture.picked=true;close();}},'Fixture option')));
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
                name: 'settings-layout-fixture',
                resolveId(id) {
                    if (id === '/__fixture.js') return '\0settings-layout-fixture.js';
                },
                load(id) {
                    if (id === '\0settings-layout-fixture.js') return entry;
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
        height: 850,
        webPreferences: { backgroundThrottling: false },
    });
    const evaluate = (code) => window.webContents.executeJavaScript(code);
    const wait = async (code, label) => {
        const start = performance.now();

        while (!(await evaluate(`Boolean(${code})`))) {
            if (performance.now() - start > 10000) throw new Error('Timed out waiting for ' + label);
            await delay(10);
        }
    };
    const tab = (text) =>
        `[...document.querySelectorAll('[role="tab"]')].find((item)=>item.textContent.trim() === ${JSON.stringify(text)})`;
    const tabClick = async (text) => evaluate(`${tab(text)}.click()`);
    const panelFor = (text) => `document.getElementById(${tab(text)}.getAttribute('aria-controls'))`;
    const assertActiveTab = async (text) => {
        await wait(`${tab(text)}.getAttribute('aria-selected') === 'true'`, 'selected settings tab');
        const indicators =
            await evaluate(`[...document.querySelectorAll('.htp-settings__tabs [role="tab"]')].map(tab=>({
            selected:tab.getAttribute('aria-selected')==='true',
            border:getComputedStyle(tab).borderBottomColor,
            pseudo:getComputedStyle(tab,'::after').content
        }))`);

        assert.equal(indicators.filter(({ selected }) => selected).length, 1);
        assert.ok(
            indicators.every(({ pseudo }) => pseudo === 'none'),
            'only the application tab border is rendered',
        );
        assert.ok(indicators.every(({ selected, border }) => selected === (border !== 'rgba(0, 0, 0, 0)')));
    };
    const metrics = () =>
        evaluate(`(() => {
      const panel = document.querySelector('[role="tabpanel"]:not([hidden])');
      const root = document.querySelector('.htp-settings');
      const table = panel.querySelector('table');
      const cards = [...panel.querySelectorAll('.htp-sandbox-card')].map(card => {
        const {x, y, width, height} = card.getBoundingClientRect();
        return {x, y, width, height};
      });
      const over = [...panel.querySelectorAll('input,select,textarea,button,table')].filter((el)=>{
        const rect = el.getBoundingClientRect();
        const bounds = panel.getBoundingClientRect();
        return rect.width > 0 && rect.right > bounds.right + 1;
      }).map(el=>el.textContent.trim().slice(0,60)||el.getAttribute('aria-label')||el.tagName);
      return {viewport: window.innerWidth, root:root.clientWidth, panel:panel.clientWidth,
        panelScroll:panel.scrollWidth, pageScroll:document.documentElement.scrollWidth,
        cards, tableDisplay:table ? getComputedStyle(table).display : undefined, over};
    })()`);
    const capture = async (name) => {
        if (process.env.HTP_SETTINGS_SHOTS) {
            await evaluate('document.fonts.ready.then(() => true)');
            window.webContents.invalidate();
            await delay(200);
            await window.webContents.capturePage();
            await delay(100);
            writeFileSync(
                join(process.env.HTP_SETTINGS_SHOTS, name + '.png'),
                (await window.webContents.capturePage()).toPNG(),
            );
        }
    };
    const assertNoOverflow = (layout) => {
        assert.ok(
            layout.root <= layout.viewport && layout.pageScroll <= layout.viewport,
            'settings do not force horizontal page scrolling',
        );
        assert.ok(layout.panelScroll <= layout.panel + 1, 'settings panel does not scroll horizontally');
        assert.deepEqual(layout.over, [], 'controls do not overflow the panel');
    };
    const activePanel = `document.querySelector('[role="tabpanel"]:not([hidden])')`;
    const findButton = (label) =>
        `[...(${activePanel}).querySelectorAll('button')].find(btn=>btn.textContent.trim()===${JSON.stringify(label)})`;
    const profileFeedback = `document.querySelector('[aria-label="Docker sandbox profiles"] [role="status"]')`;
    const assignmentFeedback = `document.querySelector('[aria-label="Workspace assignment"] > [role="status"]')`;
    const chooser = `document.querySelector('[aria-label="Workspace assignment"] select:nth-of-type(1)')`;
    const execution = `document.querySelectorAll('[aria-label="Workspace assignment"] select')[1]`;
    const firstRow = `document.querySelector('[aria-label="Current sandbox assignments"] tbody tr')`;
    const assertVisible = async (selector) => {
        assert.equal(
            await evaluate(`(() => {
            const element = (${selector});
            if (!element) return false;
            const rect = element.getBoundingClientRect();
            const panel = (${activePanel}).getBoundingClientRect();
            return rect.height > 0 && rect.top >= Math.max(panel.top, 0)
              && rect.bottom <= Math.min(panel.bottom, innerHeight);
        })()`),
            true,
            'feedback is within the visible settings panel',
        );
    };

    try {
        await server.listen();
        await window.loadURL(server.resolvedUrls.local[0]);
        window.webContents.debugger.attach('1.3');
        await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
        window.setSize(1000, 850);
        await wait('innerWidth >= 980', 'wide window');
        await wait(`!!(${tab('Sandboxes')})`, 'Settings');
        const tabs = await evaluate(`[...document.querySelectorAll('.htp-settings__tabs [role="tab"]')].map(tab=>{
            const panel=document.getElementById(tab.getAttribute('aria-controls'));
            return {id:tab.id.split('-').slice(1,-1).join('-'),label:tab.textContent.trim(),
                linked:panel?.getAttribute('aria-labelledby')===tab.id};
        })`);

        assert.deepEqual(
            tabs.map(({ id, label }) => [id, label]),
            [
                ['agent', 'Agent'],
                ['system-prompt', 'System Prompt'],
                ['compaction', 'Compaction'],
                ['models', 'Models'],
                ['telegram', 'Telegram'],
                ['a2a', 'A2A'],
                ['mergery', 'Mergery'],
                ['workspace', 'Workspace & data'],
                ['sandboxes', 'Sandboxes'],
                ['interface', 'Interface'],
            ],
        );
        assert.ok(
            tabs.every(({ linked }) => linked),
            'each contributed tab identifies its own mounted panel',
        );
        assert.equal(await evaluate(`${panelFor('Mergery')}.childElementCount`), 0);
        assert.equal(await evaluate(`${panelFor('A2A')}.childElementCount`), 0);
        assert.ok(
            await evaluate(`${panelFor('Sandboxes')}.childElementCount > 0`),
            'hidden persistent page is mounted',
        );

        await tabClick('Mergery');
        await wait(
            `fixture.mountReads.routers === 1 && ${panelFor('Mergery')}.childElementCount > 0`,
            'active Mergery contribution',
        );
        await tabClick('Sandboxes');
        await wait(`${panelFor('Mergery')}.childElementCount === 0`, 'inactive Mergery unmount');
        await assertActiveTab('Sandboxes');
        await wait(`document.querySelector('[role="tabpanel"]:not([hidden]) select')`, 'Sandbox settings');
        await evaluate(`(() => {
          const select = document.querySelector('[role="tabpanel"]:not([hidden]) select');
          select.value = fixture.sandbox.id;
          select.dispatchEvent(new Event('change',{bubbles:true}));
        })()`);
        await wait(`document.querySelector('input[value="Node development"]')`, 'selected profile');
        const wide = await metrics();

        assertNoOverflow(wide);
        assert.equal(wide.cards.length, 2);
        assert.equal(
            await evaluate(
                `getComputedStyle(document.querySelector('[aria-label="Workspace assignment"] select')).textTransform`,
            ),
            'none',
            'case-sensitive workspace paths are displayed without uppercasing',
        );
        assert.ok(
            Math.abs(wide.cards[0].y - wide.cards[1].y) <= 1,
            'wide settings show profiles and assignments side by side',
        );
        assert.ok(wide.cards[1].x > wide.cards[0].x, 'workspace assignment has its own column');
        console.log('wide', wide);
        await capture('sandboxes-wide');

        window.setSize(530, 850);
        await wait('innerWidth <= 540', 'narrow window');
        const narrow = await metrics();

        assertNoOverflow(narrow);
        assert.ok(
            narrow.cards[1].y >= narrow.cards[0].y + narrow.cards[0].height,
            'narrow cards stack in reading order',
        );
        assert.equal(narrow.tableDisplay, 'block', 'CyberCore stacked assignment table is responsive to the panel');
        console.log('narrow', narrow);
        await capture('sandboxes-narrow');

        await evaluate(`${activePanel}.scrollTop=100000`);
        await capture('sandboxes-assignment');

        window.webContents.setZoomFactor(2);
        await wait('innerWidth < 280', 'enlarged text');
        assertNoOverflow(await metrics());
        await evaluate(`(() => {
            const current = document.querySelector('[role="tab"][aria-selected="true"]');
            current.focus();
            current.dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true}));
        })()`);
        await assertActiveTab('Interface');
        await wait(
            `(() => {
            const strip = document.querySelector('.htp-settings__tabs');
            const selected = strip.querySelector('[aria-selected="true"]');
            const bounds = strip.getBoundingClientRect();
            const rect = selected.getBoundingClientRect();
            return strip.scrollLeft > 0 && rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1;
        })()`,
            'keyboard scrolls to the last tab',
        );
        await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Home',bubbles:true}))`);
        await assertActiveTab('Agent');
        await wait(`${activePanel}.querySelector('.htp-settings__row')`, 'agent settings');
        const stacked = await evaluate(`(() => {
          const row = ${activePanel}.querySelector('.htp-settings__row');
          return getComputedStyle(row).flexDirection === 'column';
        })()`);

        assert.equal(stacked, true, 'large text in a narrow panel stacks labels above controls');
        assertNoOverflow(await metrics());
        await capture('agent-large-text');
        window.webContents.setZoomFactor(1);
        await wait('innerWidth >= 500', 'normal text');
        await tabClick('Sandboxes');
        await wait(`${findButton('Save profile')}`, 'selected profile draft preserved');
        assert.equal(
            await evaluate(`${findButton('Delete profile')}.disabled`),
            true,
            'assigned profile cannot be deleted',
        );

        // Exercise the actual UI against an in-memory settings API, not a Docker host.
        await evaluate(`${findButton('Add mount')}.click()`);
        await wait(`document.querySelectorAll('.htp-sandbox-mount').length === 2`, 'new bind mount');
        assert.equal(
            await evaluate(
                `[...document.querySelectorAll('.htp-sandbox-mount input[type="checkbox"]')].at(-1).checked`,
            ),
            true,
            'new mounts are read-only by default',
        );
        await evaluate(`[...document.querySelectorAll('.htp-sandbox-mount button')].at(-1).click()`);
        await wait(`document.querySelectorAll('.htp-sandbox-mount').length === 1`, 'draft mount removed');
        assert.equal(await evaluate('fixture.requests.length'), 0, 'editing a draft does not save it');

        await evaluate('fixture.rejectNext = true');
        await evaluate(`${findButton('Save profile')}.click()`);
        await wait(
            `document.querySelector('[aria-label="Docker sandbox profiles"] [role="alert"]')?.textContent === 'Fixture storage error'`,
            'profile failure feedback',
        );
        assert.equal(await evaluate(`${assignmentFeedback}?.textContent`), '');
        assert.equal(await evaluate('fixture.saved.dockerSandboxes.assignments.length'), 1);

        await evaluate(`${findButton('Add mount')}.click()`);
        await wait(`document.querySelectorAll('.htp-sandbox-mount').length === 2`, 'new mount to persist');
        await evaluate(`(() => {
            const fields = [...document.querySelectorAll('.htp-sandbox-mount')].at(-1).querySelectorAll('input:not([type=checkbox])');
            const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
            for (const [index, value] of ['/fixture/readonly', '/readonly'].entries()) {
                setValue.call(fields[index], value);
                fields[index].dispatchEvent(new Event('input', {bubbles:true}));
            }
        })()`);
        const privateTmpCheckbox = `document.querySelector('input[aria-describedby="htp-private-tmp-hint"]')`;
        assert.equal(await evaluate(`${privateTmpCheckbox}.checked`), false, 'legacy profile does not opt in');
        await evaluate(`${privateTmpCheckbox}.click()`);
        await evaluate(`${findButton('Save profile')}.click()`);
        await wait(`${profileFeedback}?.textContent === 'Profile saved.'`, 'profile save feedback');
        const expectedMount = { source: '/fixture/readonly', target: '/readonly', readOnly: true };
        const expectedProfile = await evaluate('fixture.sandbox');
        expectedProfile.mounts.push(expectedMount);
        expectedProfile.privateTmpVolume = true;
        assert.deepEqual(
            await evaluate('fixture.saved.dockerSandboxes.profiles[0]'),
            expectedProfile,
            'a new mount persists with its default read-only flag',
        );
        await evaluate(`(() => {
            const select = document.querySelector('[aria-label="Docker sandbox profiles"] select');
            select.value = '';
            select.dispatchEvent(new Event('change', {bubbles:true}));
        })()`);
        await wait(`document.querySelectorAll('.htp-sandbox-mount').length === 0`, 'new profile draft');
        await evaluate(`(() => {
            const select = document.querySelector('[aria-label="Docker sandbox profiles"] select');
            select.value = fixture.sandbox.id;
            select.dispatchEvent(new Event('change', {bubbles:true}));
        })()`);
        await wait(`document.querySelectorAll('.htp-sandbox-mount').length === 2`, 'saved profile reopened');
        assert.equal(await evaluate(`${privateTmpCheckbox}.checked`), true, 'opt-in persists when reopened');
        assert.deepEqual(
            await evaluate(`(() => {
            const fields = [...document.querySelectorAll('.htp-sandbox-mount')].at(-1).querySelectorAll('input');
            return {source:fields[0].value,target:fields[1].value,readOnly:fields[2].checked};
        })()`),
            expectedMount,
            'reopened mount preserves its values and checked state',
        );
        assert.equal(await evaluate('fixture.saved.dockerSandboxes.assignments.length'), 1);

        await evaluate('fixture.seedAssignments(12)');
        await wait(
            `document.querySelectorAll('[aria-label="Current sandbox assignments"] tbody tr').length === 13`,
            'long assignment list',
        );
        await evaluate(`(() => {
            const select = ${chooser};
            select.value = fixture.other;
            select.dispatchEvent(new Event('change', {bubbles:true}));
            (${execution}).scrollIntoView({block:'center'});
        })()`);
        await wait(`${execution}.value === ''`, 'unassigned workspace selected');
        await evaluate(`(() => {
            fixture.rejectNext = true;
            const select = ${execution};
            select.value = fixture.sandbox.id;
            select.dispatchEvent(new Event('change', {bubbles:true}));
        })()`);
        const chooserAlert = `document.querySelector('[aria-label="Workspace assignment"] > [role="alert"]')`;
        await wait(`${chooserAlert}?.textContent === 'Fixture storage error'`, 'chooser failure');
        await assertVisible(chooserAlert);
        assert.equal(await evaluate(`${execution}.value`), '', 'failed save keeps the prior command target');
        assert.equal(await evaluate('fixture.saved.dockerSandboxes.assignments.length'), 13);

        await evaluate(`(() => {
            const button = (${firstRow}).querySelector('button');
            button.scrollIntoView({block:'center'});
            fixture.rejectNext = true;
            button.click();
        })()`);
        const rowAlert = `(${firstRow}).querySelector('[role="alert"]')`;
        await wait(`${rowAlert}?.textContent === 'Fixture storage error'`, 'row failure');
        await assertVisible(rowAlert);
        assert.equal(await evaluate('fixture.saved.dockerSandboxes.assignments.length'), 13);
        await evaluate('fixture.seedAssignments(0)');
        await wait(
            `document.querySelectorAll('[aria-label="Current sandbox assignments"] tbody tr').length === 1`,
            'original assignment list restored',
        );

        assert.equal(
            await evaluate(`${findButton('Unassign')}.getAttribute('aria-label')`),
            'Unassign sandbox for ' + (await evaluate('fixture.path')),
            'the accessible name starts with the visible action and identifies the workspace',
        );
        await evaluate(`${findButton('Unassign')}.click()`);
        await wait(
            `${assignmentFeedback}?.textContent === 'Unassigned sandbox for ' + fixture.path + '.'`,
            'assignment save feedback',
        );
        assert.equal(await evaluate('fixture.saved.dockerSandboxes.assignments.length'), 0);
        assert.equal(await evaluate('fixture.saved.dockerSandboxes.profiles.length'), 1);
        assert.equal(await evaluate(`${findButton('Delete profile')}.disabled`), false);

        await evaluate(`${findButton('Delete profile')}.click()`);
        await wait(`${profileFeedback}?.textContent === 'Profile deleted.'`, 'profile delete feedback');
        assert.equal(await evaluate('fixture.saved.dockerSandboxes.profiles.length'), 0);

        // Integrations preserve their existing lifecycle when the host runtime appears.
        await evaluate('fixture.enableRuntime()');
        await wait('fixture.mountReads.telegram===1', 'persistent hidden Telegram page');
        assert.equal(await evaluate('fixture.mountReads.a2a'), 0);
        assert.equal(await evaluate(`${panelFor('A2A')}.childElementCount`), 0);
        await tabClick('Telegram');
        await assertActiveTab('Telegram');
        assert.equal(await evaluate('fixture.mountReads.telegram'), 1);
        await tabClick('A2A');
        await wait('fixture.mountReads.a2a===1', 'active A2A contribution');
        await tabClick('Agent');
        await wait(`${panelFor('A2A')}.childElementCount===0`, 'inactive A2A unmount');
        await tabClick('A2A');
        await wait('fixture.mountReads.a2a===2', 'A2A remount');
        assert.equal(await evaluate('fixture.mountReads.telegram'), 1, 'Telegram stays mounted when hidden');
        await tabClick('Mergery');
        await wait('fixture.mountReads.routers===2', 'Mergery remount');
        await tabClick('Agent');
        await wait(`${panelFor('Mergery')}.childElementCount===0`, 'Mergery remount remains active-only');

        // Compact external-folder controls must preserve read-only default and the actual settings payload.
        window.setSize(1000, 850);
        await wait('innerWidth >= 980', 'wide external folders');
        await evaluate(`(() => {
            fixture.browseCalls = 0;
            fixture.pickedFolder = '/fixture/read-only';
            window.htp = {
                async pickFolder() { fixture.browseCalls++; return fixture.pickedFolder; },
                async chatGpt() { return {accounts:[],signingIn:false}; },
                onChatGptChanged() { return ()=>{}; },
                async providerKeys() { return {available:false,savedProviders:[]}; },
            };
        })()`);
        await tabClick('Workspace & data');
        await assertActiveTab('Workspace & data');
        const folders = `document.querySelector('.htp-external-folders')`;
        const folderPath = `${folders}.querySelector('[aria-label="External folder path"]')`;
        const browse = `[...${folders}.querySelectorAll('button')].find(button => button.textContent.trim() === 'Browse')`;
        const addFolder = `[...${folders}.querySelectorAll('button')].find(button => button.textContent.trim() === 'Add folder')`;
        const allowWrite = `${folders}.querySelector('input[type=checkbox]')`;
        const workspaceChoice = `${folders}.querySelector('select')`;
        await wait(`!!(${folderPath}) && !(${browse}).disabled`, 'external folder form ready');
        await evaluate(`${folders}.scrollIntoView({block:'center'})`);
        await capture('external-folders-wide');
        const layoutFolders = () =>
            evaluate(`(() => {
            const form = ${folders};
            const bounds = form.getBoundingClientRect();
            const workspaceControl = (${workspaceChoice});
            const workspace = workspaceControl.getBoundingClientRect();
            const label = document.createRange();
            label.selectNode(workspaceControl.parentElement.firstChild);
            const workspaceLabel = label.getBoundingClientRect();
            const path = (${folderPath}).getBoundingClientRect();
            const browse = (${browse}).getBoundingClientRect();
            const add = (${addFolder}).getBoundingClientRect();
            const checkbox = (${allowWrite})?.closest('label').getBoundingClientRect();
            const controls = [...form.querySelectorAll('input:not([type=checkbox]), select, button')];
            return {width:bounds.width, workspace:workspace.width, path:path.width, browse:browse.width,
                workspaceInline:workspaceLabel.right <= workspace.left && Math.abs((workspaceLabel.top+workspaceLabel.bottom-workspace.top-workspace.bottom)/2) <= 4,
                pathAndBrowseSameRow:Math.abs(path.top-browse.top) <= 4 && path.right <= browse.left,
                writeAndAddSameRow:!!checkbox && Math.abs(checkbox.top-add.top) <= 8,
                addWidth:add.width, overflow:controls.some(el=>el.getBoundingClientRect().right > bounds.right+1)};
        })()`);
        const compact = await layoutFolders();
        console.log('external folders wide', compact);
        assert.equal(compact.workspaceInline, true, 'workspace label and selector share a row');
        assert.equal(compact.pathAndBrowseSameRow, true, 'folder path and Browse share a row');
        assert.equal(compact.writeAndAddSameRow, true, 'write choice and Add share a row');
        assert.ok(compact.addWidth < compact.width / 2, 'Add folder remains a compact button');
        assert.equal(compact.overflow, false);
        assert.equal(await evaluate(`(${allowWrite}).checked`), false);
        assert.equal(await evaluate(`(${allowWrite}).closest('label').textContent.trim()`), 'Allow write access');
        assert.equal(await evaluate(`(${addFolder}).disabled`), true);

        const requestCount = await evaluate('fixture.requests.length');
        await evaluate(`(${browse}).click()`);
        await wait(`(${folderPath}).value === '/fixture/read-only'`, 'folder picked');
        assert.equal(await evaluate('fixture.requests.length'), requestCount, 'Browse never grants access');
        await evaluate(`fixture.pickedFolder = undefined; (${browse}).click()`);
        await wait('fixture.browseCalls === 2', 'cancelled Browse request');
        assert.equal(await evaluate(`(${folderPath}).value`), '/fixture/read-only');
        assert.equal(await evaluate('fixture.requests.length'), requestCount);

        const key = async (key, code, windowsVirtualKeyCode, text) => {
            const params = { key, code, windowsVirtualKeyCode };
            await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
                type: 'keyDown',
                ...params,
                ...(text && { text }),
            });
            await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...params });
        };

        await evaluate(`(${folderPath}).focus()`);
        await key('Enter', 'Enter', 13, '\r');
        await wait('fixture.saved.externalFolderGrants?.length === 1', 'keyboard submits a default read-only grant');
        const firstGrant = {
            workspacePath: await evaluate('fixture.path'),
            path: '/fixture/read-only',
            access: 'read',
        };

        assert.deepEqual(await evaluate('fixture.saved.externalFolderGrants'), [firstGrant]);
        await wait(`(${folderPath}).value === '' && !(${allowWrite}).checked`, 'read-only draft reset');

        await evaluate(`(() => {
            const select = ${workspaceChoice};
            select.value = fixture.other;
            select.dispatchEvent(new Event('change',{bubbles:true}));
            fixture.pickedFolder = '/fixture/writable';
            (${browse}).click();
        })()`);
        await wait(`(${folderPath}).value === '/fixture/writable'`, 'pick for another workspace');
        await evaluate(`(${folderPath}).focus()`);
        await key('Tab', 'Tab', 9);
        await key('Tab', 'Tab', 9);
        await wait(`document.activeElement === (${allowWrite})`, 'keyboard reaches write checkbox');
        await key(' ', 'Space', 32, ' ');
        await wait(`(${allowWrite}).checked`, 'Space explicitly chooses write access');
        assert.equal(
            await evaluate('fixture.saved.externalFolderGrants.length'),
            1,
            'draft checkbox never grants access',
        );
        await evaluate(`(${addFolder}).click()`);
        await wait('fixture.saved.externalFolderGrants?.length === 2', 'write grant saved');
        const secondGrant = {
            workspacePath: await evaluate('fixture.other'),
            path: '/fixture/writable',
            access: 'write',
        };

        assert.deepEqual(await evaluate('fixture.saved.externalFolderGrants'), [firstGrant, secondGrant]);
        await wait(`(${folderPath}).value === '' && !(${allowWrite}).checked`, 'write grant resets to read-only');

        for (const width of [530, 320]) {
            window.setSize(width, 850);
            await wait(`innerWidth <= ${width + 10}`, 'narrow external folders');
            await evaluate(`${folders}.scrollIntoView({block:'center'})`);
            assert.equal((await layoutFolders()).overflow, false, 'narrow folder controls wrap without overflow');
            assertNoOverflow(await metrics());
            await capture('external-folders-' + width);
        }

        window.setSize(530, 850);
        window.webContents.setZoomFactor(2);
        await wait('innerWidth < 280', 'external folders enlarged');
        assert.equal((await layoutFolders()).overflow, false, 'enlarged folder controls remain in the panel');
        assertNoOverflow(await metrics());
        await evaluate(`${folders}.scrollIntoView({block:'start'})`);
        await capture('external-folders-large-text');
        window.webContents.setZoomFactor(1);
        await wait('innerWidth >= 500', 'normal text restored');
        await evaluate('delete window.htp');

        await evaluate('fixture.mountDropdown()');
        await wait(`document.querySelector('button[aria-haspopup="menu"]')`, 'menu trigger');
        await evaluate(`document.querySelector('button[aria-haspopup="menu"]').click()`);
        await wait(`document.querySelector('[role="menu"]')`, 'menu');
        const menu = await evaluate(`(() => {
            const menu = document.querySelector('[role="menu"]');
            return {display:getComputedStyle(menu).display, width:menu.getBoundingClientRect().width,
                height:menu.getBoundingClientRect().height};
        })()`);

        console.log('menu', menu);
        await capture('menu');
        assert.ok(
            menu.display !== 'none' && menu.width > 0 && menu.height > 0,
            'portal menu must be visible with real CyberCore CSS',
        );
        await evaluate(`document.querySelector('[role="menuitem"]').click()`);
        await wait(`fixture.picked && !document.querySelector('[role="menu"]')`, 'visible dropdown selection');
        console.log('Settings layout and visible portal menu passed.');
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
