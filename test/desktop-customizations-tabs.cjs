// Real Customizations view and router editor, with a synthetic local store and no runtime or providers.
const assert = require('node:assert/strict');
const console = require('node:console');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow } = require('electron');

const profile = mkdtempSync(join(tmpdir(), 'htp-customizations-tabs-'));
app.setPath('userData', profile);

const fixture = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { CustomizationsView } from '/src/renderer/components/CustomizationsView.tsx';
import { AppController } from '/src/renderer/state/controller.ts';
import 'cybercore-css/dist/cybercore.min.css';
import '/src/renderer/app.css';
const app = new AppController();
app.set({customizations:{
    workspacePath: '', instructions: [{id:'instructions-fixture', enabled:true, path:'/fixture/AGENTS.md', relativePath:'AGENTS.md',
        scope:'user', kind:'agents-md', name:'Fixture instructions', activation:'always', precedence:0}],
    skills: [{id:'skill-fixture', enabled:true, path:'/fixture/skills/example', relativePath:'skills/example',
        scope:'user', name:'Fixture skill', description:'A synthetic skill', userInvocable:true, disableModelInvocation:false}],
    agents: [], personalities: [], modelRouters: [], modelRouterIssues: [],
    mcpServers: [], lspServers: [], hooks: [], hookIssues: [],
    toolListing: {ok:false, reason:'failed', detail:'Fixture tool listing unavailable'}
}});
createRoot(document.querySelector('main')).render(createElement(CustomizationsView, {app}));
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
                name: 'customizations-tabs-fixture',
                resolveId: (id) => (id === '/__tabs.js' ? '\0tabs.js' : undefined),
                load: (id) => (id === '\0tabs.js' ? fixture : undefined),
                configureServer(server) {
                    server.middlewares.use((request, response, next) => {
                        if (request.url !== '/') return next();
                        response.setHeader('Content-Type', 'text/html');
                        response.end('<!doctype html><main></main><script type="module" src="/__tabs.js"></script>');
                    });
                },
            },
        ],
    });
    const window = new BrowserWindow({ show: false, width: 1000, height: 700 });
    const execute = (source) => window.webContents.executeJavaScript(source);
    const read = () =>
        execute(`(() => {
        const tabs = [...document.querySelectorAll('[aria-label="Customization types"] [role="tab"]')];
        const panels = [...document.querySelectorAll('[role="tabpanel"]')];
        const selected = tabs.find((tab) => tab.getAttribute('aria-selected') === 'true');
        return {
            selected: selected?.textContent ?? null,
            focusId: document.activeElement?.id,
            tabStops: tabs.filter((tab) => tab.tabIndex === 0).map((tab) => tab.id),
            visiblePanels: panels.filter((panel) => !panel.hidden).map((panel) => panel.id),
            visibleText: panels.find((panel) => !panel.hidden)?.textContent ?? '',
            tabs: tabs.map((tab) => ({id:tab.id, controls:tab.getAttribute('aria-controls'),
                labelledBy:document.getElementById(tab.getAttribute('aria-controls'))?.getAttribute('aria-labelledby')})),
            panels: panels.length,
            selectedId: selected?.id,
            controlledId: selected?.getAttribute('aria-controls'),
            editorMounted: Boolean(document.querySelector('form[aria-label="Model router editor"]')),
            editorVisible: document.querySelector('form[aria-label="Model router editor"]')?.checkVisibility() ?? false,
            draft: document.querySelector('[name="display-name"]')?.value ?? null,
        };
    })()`);
    const waitFor = async (predicate) => {
        const deadline = Date.now() + 3000;

        do {
            const state = await read();
            if (predicate(state)) return state;
            await delay(20);
        } while (Date.now() < deadline);

        throw new Error('Tabs did not settle: ' + JSON.stringify(await read()));
    };
    const focusTab = (label) =>
        execute(
            `[...document.querySelectorAll('[role="tab"]')].find(tab => tab.textContent.startsWith(${JSON.stringify(label)})).focus()`,
        );
    const assertState = (state, label) => {
        assert.ok(state.selected.startsWith(label), 'Wrong selected tab: ' + state.selected);
        assert.equal(state.focusId, state.selectedId, 'Keyboard focus follows selection');
        assert.deepEqual(state.tabStops, [state.selectedId], 'Only the selected tab is a Tab stop');
        assert.deepEqual(state.visiblePanels, [state.controlledId], 'Only the selected panel is visible');
    };

    try {
        await server.listen();
        await window.loadURL(server.resolvedUrls.local[0]);
        await waitFor((state) => state.tabs.length === 9);
        window.webContents.debugger.attach('1.3');

        const key = async (key, keyCode, modifiers = 0) => {
            const params = { key, code: key, windowsVirtualKeyCode: keyCode, modifiers };
            await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', ...params });
            await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...params });
        };

        await focusTab('Instructions');
        await key('ArrowRight', 39);
        let state = await waitFor((state) => state.selected?.startsWith('Skills'));
        assertState(state, 'Skills');
        assert.match(state.visibleText, /Fixture skill/);
        assert.doesNotMatch(state.visibleText, /Fixture instructions/);
        assert.equal(state.panels, state.tabs.length);
        assert.ok(
            state.tabs.every((tab) => tab.id && tab.controls && tab.labelledBy === tab.id),
            'Every tab and panel are linked in both directions',
        );
        assert.equal(new Set(state.tabs.map((tab) => tab.id)).size, 9);
        assert.equal(new Set(state.tabs.map((tab) => tab.controls)).size, 9);

        await key('Tab', 9);
        state = await read();
        assert.equal(state.focusId, state.controlledId, 'Tab leaves the tablist for the selected panel');
        await key('Tab', 9, 8);
        assertState(await read(), 'Skills');

        await key('Home', 36);
        state = await waitFor((state) => state.selected?.startsWith('Instructions'));
        assertState(state, 'Instructions');
        assert.match(state.visibleText, /Fixture instructions/);
        await key('ArrowLeft', 37);
        assertState(await waitFor((state) => state.selected?.startsWith('Tools')), 'Tools');
        await key('ArrowRight', 39);
        assertState(await waitFor((state) => state.selected?.startsWith('Instructions')), 'Instructions');
        await key('End', 35);
        assertState(await waitFor((state) => state.selected?.startsWith('Tools')), 'Tools');

        // Move to Model Routers via keyboard, create a draft and switch away without discarding it.
        for (let i = 0; i < 4; ++i) await key('ArrowLeft', 37);
        assertState(await waitFor((state) => state.selected?.startsWith('Model Routers')), 'Model Routers');
        await execute(
            "[...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'New model router').click()",
        );
        await waitFor((state) => state.editorVisible);
        await execute("document.querySelector('[name=display-name]').focus()");
        await window.webContents.debugger.sendCommand('Input.insertText', { text: 'Unsaved draft' });
        await waitFor((state) => state.draft === 'Unsaved draft');
        await execute(
            'void (window.originalEditor = document.querySelector(\'form[aria-label="Model router editor"]\'))',
        );
        await focusTab('Model Routers');
        await key('ArrowRight', 39);
        state = await waitFor((state) => state.selected?.startsWith('MCP servers'));
        assertState(state, 'MCP servers');
        assert.equal(state.editorMounted, true, 'Router editor remains mounted');
        assert.equal(state.editorVisible, false, 'Inactive editor is hidden');
        await key('ArrowLeft', 37);
        state = await waitFor((state) => state.selected?.startsWith('Model Routers'));
        assertState(state, 'Model Routers');
        assert.equal(state.editorVisible, true);
        assert.equal(state.draft, 'Unsaved draft', 'Keyboard tab switch preserves an unsaved edit');
        assert.equal(
            await execute(
                'window.originalEditor === document.querySelector(\'form[aria-label="Model router editor"]\')',
            ),
            true,
        );
        console.log(
            'PASS: Customizations tab keyboard navigation, ARIA relationships, focus order and retained router draft',
        );
    } finally {
        window.destroy();
        await server.close();
    }
}

run()
    .then(() => app.exit(0))
    .catch((error) => {
        console.error(error);
        app.exit(1);
    });
app.on('quit', () => rmSync(profile, { recursive: true, force: true }));
