// Actual editor area and controller with a synthetic workspace and local plan tabs.
const assert = require('node:assert/strict');
const console = require('node:console');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { performance } = require('node:perf_hooks');
const process = require('node:process');
const { setTimeout: delay } = require('node:timers/promises');
const { URL } = require('node:url');
const { app, BrowserWindow } = require('electron');

const profile = mkdtempSync(join(tmpdir(), 'htp-editor-tabs-'));
app.setPath('userData', profile);
const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { EditorArea } from '/src/renderer/components/EditorArea.tsx';
import { AppController } from '/src/renderer/state/controller.ts';
import 'cybercore-css/dist/cybercore.min.css';
import '/src/renderer/app.css';

const app = new AppController();
const fixture = window.fixture = { app, actions: [] };
const tabs = Array.from({length:12}, (_,i)=>({
    id:'plan-'+i, kind:'plan', title:'Implementation plan '+(i+1),
    path:'/fixture/plan-'+i+'.md', diff:{modified:'# Plan '+(i+1)},
}));
Object.defineProperty(app,'api',{value:{models:async()=>({models:[],modes:[]})}});
window.htp = {
    onTerminal: () => () => {},
    terminal: async () => {},
    copyText: async () => {},
};
const openTerminal = app.openTerminal.bind(app);
fixture.restoreTerminal = () => { app.openTerminal = openTerminal; };
app.openBrowser = () => fixture.actions.push('browser');
app.openTerminal = () => fixture.actions.push('terminal');
app.pickWorkspace = async () => { fixture.actions.push('workspace'); };
app.set({
    phase:'ready', tabs, activeTabId:'plan-11',
    workspaces:[{path:'/fixture/repo',name:'Repository with a long name',branch:'feature/long-branch-name',controllerId:'repo',trusted:true,trustReasons:[]}],
});
createRoot(document.getElementById('root')).render(React.createElement('div',{className:'htp-root',style:{width:'448px'}},
    React.createElement('div',{className:'htp-body'},React.createElement(EditorArea,{app})),
    React.createElement('button',{id:'outside'},'Outside editor tabs')));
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
                name: 'editor-tabs-fixture',
                resolveId(id) {
                    if (id === '/__fixture.js') return '\0editor-tabs-fixture.js';
                },
                load(id) {
                    if (id === '\0editor-tabs-fixture.js') return entry;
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
        width: 940,
        height: 700,
        webPreferences: { backgroundThrottling: false },
    });
    const externalRequests = [];
    window.webContents.session.webRequest.onBeforeRequest((details, callback) => {
        const url = new URL(details.url);
        const allowed = url.hostname === '127.0.0.1' || url.protocol === 'data:' || url.protocol === 'blob:';

        if (!allowed) externalRequests.push(details.url);

        callback({ cancel: !allowed });
    });
    const evaluate = (code) => window.webContents.executeJavaScript(code);
    const wait = async (condition, label) => {
        const start = performance.now();

        while (!(await evaluate(`Boolean(${condition})`))) {
            if (performance.now() - start > 10_000) throw new Error('Timed out waiting for ' + label);
            await delay(10);
        }
    };
    const key = async (key, code, windowsVirtualKeyCode, modifiers = 0, text) => {
        const params = { key, code, windowsVirtualKeyCode, modifiers };
        await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
            type: 'keyDown',
            ...params,
            ...(text && { text }),
        });
        await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...params });
    };
    const strip = 'document.querySelector(".htp-tabs__editors")';
    const selected = `${strip}.querySelector('[role="tab"][aria-selected="true"]')`;
    const selectionVisible = `(() => {
        const strip = ${strip};
        const active = (${selected}).closest('.htp-tab').getBoundingClientRect();
        const visible = strip.getBoundingClientRect();
        return active.left >= visible.left-1 && active.right <= visible.right+1;
    })()`;
    const metrics = () =>
        evaluate(`(() => {
        const strip = document.querySelector('.htp-tabs__editors') ?? document.querySelector('.htp-tabs');
        const stripBounds = strip.getBoundingClientRect();
        const bar = document.querySelector('.htp-tabs').getBoundingClientRect();
        const actions = [...document.querySelectorAll('.htp-tabs__action,.htp-tab--action')].map(button=>button.getBoundingClientRect());
        const items = [...strip.querySelectorAll('.htp-tab:not(.htp-tab--action)')].map(tab=>({
            width:tab.getBoundingClientRect().width,
            label:tab.querySelector('.htp-truncate').getBoundingClientRect().width,
            close:tab.querySelector('.htp-tab__close')?.getBoundingClientRect().width,
        }));
        return {
            strip:strip.clientWidth, scrollWidth:strip.scrollWidth, scrollLeft:strip.scrollLeft,
            bar:bar.width, stripRight:stripBounds.right, actions:actions.map(r=>({x:r.x,width:r.width,right:r.right})), items, actionsFit:actions.every(rect=>rect.width>=24 && rect.left>=stripBounds.right-1 && rect.right<=bar.right+1),
        };
    })()`);
    const assertLayout = async () => {
        const layout = await metrics();
        console.log('editor tab layout', layout);

        assert.ok(
            layout.items.every((item) => item.label >= 24),
            'open tab labels must remain readable: ' + JSON.stringify(layout),
        );
        assert.ok(
            layout.items.filter((item) => item.close !== undefined).every((item) => item.close >= 18),
            'close buttons must not shrink',
        );
        assert.ok(
            layout.items.every((item) => item.width <= layout.strip + 1),
            'each tab can fit entirely in the scroll region',
        );
        assert.ok(layout.scrollWidth > layout.strip, 'many tabs overflow into their own scroll region');
        assert.equal(
            layout.actionsFit,
            true,
            'browser, terminal and workspace controls remain visible outside the tab scroll region: ' +
                JSON.stringify(layout),
        );
        assert.ok(await evaluate(selectionVisible), 'selected tab is fully visible including its close button');
    };

    try {
        await server.listen();
        await window.loadURL(server.resolvedUrls.local[0]);
        window.setContentSize(940, 700);
        await wait('document.querySelectorAll(".htp-tabs [role=tab]").length===13', 'all editor tabs');
        window.webContents.debugger.attach('1.3');
        await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
        // The real base layout shrinks every label to zero; fail this specific invariant first.
        const initial = await metrics();
        assert.ok(
            initial.items.every((item) => item.label >= 24),
            'open tab labels must remain readable: ' + JSON.stringify(initial),
        );
        await wait(selectionVisible, 'initial selected tab scrolled into view');
        assert.equal(
            await evaluate(`[...${strip}.querySelectorAll('[role=tab]')].every(tab => {
            const pane = document.getElementById(tab.getAttribute('aria-controls'));
            return tab.tagName === 'BUTTON' && pane?.getAttribute('role') === 'tabpanel' && pane.getAttribute('aria-labelledby') === tab.id;
        })`),
            true,
            'native tab buttons identify their actual mounted panels',
        );
        await assertLayout();
        assert.ok(await evaluate(`${strip}.scrollLeft>0`));
        await evaluate(
            `void (window.firstPane=document.getElementById((${strip}.querySelectorAll('[role=tab]')[1]).getAttribute('aria-controls')))`,
        );
        assert.ok(await evaluate('window.firstPane?.isConnected'));

        const tabButton = (index) => `${strip}.querySelectorAll('[role=tab]')[${index}]`;
        await evaluate(`(${selected}).focus()`);
        await key('Home', 'Home', 36);
        await wait('fixture.app.state.activeTabId===undefined', 'Home selects conversation');
        assert.equal(await evaluate(`document.activeElement===(${selected})`), true);
        assert.ok(await evaluate(selectionVisible));
        await key('End', 'End', 35);
        await wait("fixture.app.state.activeTabId==='plan-11'", 'End selects final editor');
        assert.equal(await evaluate(`document.activeElement===(${selected})`), true);
        assert.ok(await evaluate(selectionVisible));
        await key('ArrowRight', 'ArrowRight', 39);
        await wait('fixture.app.state.activeTabId===undefined', 'right arrow wraps');
        await key('ArrowLeft', 'ArrowLeft', 37);
        await wait("fixture.app.state.activeTabId==='plan-11'", 'left arrow wraps');
        assert.ok(await evaluate(selectionVisible));
        await key('PageUp', 'PageUp', 33, 2);
        await wait("fixture.app.state.activeTabId==='plan-10'", 'Ctrl+PageUp from a focused tab');
        assert.equal(await evaluate(`document.activeElement===(${selected})`), true);
        await key('PageDown', 'PageDown', 34, 2);
        await wait("fixture.app.state.activeTabId==='plan-11'", 'Ctrl+PageDown from a focused tab');
        assert.equal(await evaluate(`document.activeElement===(${selected})`), true);

        // Existing global Ctrl+PageDown/PageUp must reveal the active tab without stealing external focus.
        await evaluate('document.querySelector("#outside").focus()');
        await key('PageDown', 'PageDown', 34, 2);
        await wait('fixture.app.state.activeTabId===undefined', 'Ctrl+PageDown wraps');
        assert.equal(await evaluate('document.activeElement.id'), 'outside');
        assert.ok(await evaluate(selectionVisible));
        await key('PageUp', 'PageUp', 33, 2);
        await wait("fixture.app.state.activeTabId==='plan-11'", 'Ctrl+PageUp wraps');
        assert.equal(await evaluate('document.activeElement.id'), 'outside');
        assert.ok(await evaluate(selectionVisible));
        assert.equal(await evaluate('window.firstPane.isConnected'), true, 'switching tabs preserves mounted editors');

        // Native Tab traversal reaches the selected close control; keyboard closing keeps a usable focus target.
        await evaluate(`(${selected}).focus()`);
        await key('Tab', 'Tab', 9);
        assert.equal(
            await evaluate('document.activeElement.getAttribute("aria-label")'),
            'Close Implementation plan 12',
        );
        await key('Enter', 'Enter', 13, 0, '\r');
        await wait(
            "fixture.app.state.tabs.length===11 && fixture.app.state.activeTabId==='plan-10'",
            'close current editor',
        );
        assert.equal(await evaluate(`document.activeElement===(${selected})`), true);
        assert.ok(await evaluate(selectionVisible));

        // A focused inactive editor closes without changing the selected editor; focus moves to its neighbour.
        await evaluate(`(${tabButton(2)}).closest('.htp-tab').querySelector('.htp-tab__close').focus()`);
        await key('Enter', 'Enter', 13, 0, '\r');
        await wait('fixture.app.state.tabs.length===10', 'close inactive editor');
        assert.equal(await evaluate('fixture.app.state.activeTabId'), 'plan-10');
        assert.equal(await evaluate('document.activeElement.textContent.trim()'), 'Implementation plan 3');

        // Middle click still closes through the existing native action. No external browser or terminal is opened.
        await evaluate(`(${tabButton(2)}).dispatchEvent(new MouseEvent('auxclick',{button:1,bubbles:true}))`);
        await wait('fixture.app.state.tabs.length===9', 'middle click closes editor');
        await evaluate(
            'document.querySelector("#outside").focus(); fixture.app.activateTab("plan-10"); document.querySelector(".htp-root").style.width="300px"',
        );
        await wait(selectionVisible, 'resized strip still shows selected editor');
        await assertLayout();
        assert.equal(await evaluate('document.activeElement.id'), 'outside', 'resize must not steal focus');

        await evaluate(
            `document.querySelector('[aria-label="New browser"]').click();document.querySelector('[aria-label="New terminal"]').click();document.querySelector('.htp-tab--action').click()`,
        );
        assert.deepEqual(await evaluate('fixture.actions'), ['browser', 'terminal', 'workspace']);
        await evaluate(`fixture.app.set(s=>({tabs:s.tabs.filter(t=>t.id==='plan-10'),activeTabId:'plan-10'}))`);
        await wait(`${strip}.querySelectorAll('[role=tab]').length===2`, 'one editor and conversation');
        await evaluate(`(${selected}).closest('.htp-tab').querySelector('.htp-tab__close').focus()`);
        await key('Enter', 'Enter', 13, 0, '\r');
        await wait(
            'fixture.app.state.tabs.length===0 && fixture.app.state.activeTabId===undefined',
            'last editor closes',
        );
        assert.equal(
            await evaluate(`document.activeElement===(${selected})`),
            true,
            'last close restores conversation focus',
        );
        // The real xterm must not take the tab-strip focus on keyboard navigation or close.
        await evaluate(`fixture.restoreTerminal(); document.querySelector('[aria-label="New terminal"]').click();`);
        await wait('document.activeElement.classList.contains("xterm-helper-textarea")', 'explicit open focuses xterm');
        await evaluate(
            `fixture.app.openTab({kind:'plan',title:'Following plan',diff:{modified:'# Following'}},{id:'following'})`,
        );
        await wait("fixture.app.state.activeTabId==='following'", 'following editor opens');
        await evaluate(`(${selected}).focus()`);
        await key('ArrowLeft', 'ArrowLeft', 37);
        await wait(
            "fixture.app.state.tabs.find(t=>t.id===fixture.app.state.activeTabId)?.kind==='terminal'",
            'arrow selects terminal',
        );
        await delay(100);
        assert.equal(
            await evaluate(`document.activeElement===(${selected})`),
            true,
            'xterm must not steal arrow navigation focus',
        );
        await key('End', 'End', 35);
        await wait("fixture.app.state.activeTabId==='following'", 'End leaves terminal');
        await key('PageUp', 'PageUp', 33, 2);
        await wait(
            "fixture.app.state.tabs.find(t=>t.id===fixture.app.state.activeTabId)?.kind==='terminal'",
            'shortcut selects terminal',
        );
        await delay(100);
        assert.equal(
            await evaluate(`document.activeElement===(${selected})`),
            true,
            'xterm must not steal shortcut focus',
        );
        await key('End', 'End', 35);
        await wait("fixture.app.state.activeTabId==='following'", 'End selects following editor again');
        await key('Tab', 'Tab', 9);
        await key('Enter', 'Enter', 13, 0, '\r');
        await wait('fixture.app.state.tabs.length===1', 'close adjacent editor');
        await delay(100);
        assert.equal(
            await evaluate(`document.activeElement===(${selected})`),
            true,
            'close restores terminal tab focus',
        );
        await key('Home', 'Home', 36);
        await wait('fixture.app.state.activeTabId===undefined', 'Home selects conversation');
        await key('End', 'End', 35);
        await wait(
            "fixture.app.state.tabs.find(t=>t.id===fixture.app.state.activeTabId)?.kind==='terminal'",
            'End selects terminal',
        );
        await delay(100);
        assert.equal(await evaluate(`document.activeElement===(${selected})`), true, 'xterm must not steal End focus');
        await key('Home', 'Home', 36);
        await wait('fixture.app.state.activeTabId===undefined', 'Home leaves terminal');
        await key('Backquote', 'Backquote', 192, 2, '`');
        await wait(
            'document.activeElement.classList.contains("xterm-helper-textarea")',
            'explicit toggle focuses existing terminal',
        );
        await evaluate(`fixture.app.activateTab(); document.querySelector(".htp-root").style.width="100%";
            const body = document.querySelector(".htp-body");
            const left = document.createElement("aside"); left.className="htp-sidebar";
            const right = document.createElement("aside"); right.className="htp-secondary";
            body.prepend(left); body.append(right);
            fixture.actions.length=0; void (fixture.app.openTerminal=()=>fixture.actions.push("terminal"));`);
        // The application's 940px minimum window with both sidebars at 150% page zoom.
        window.webContents.setZoomFactor(1.5);
        await wait('document.querySelector(".htp-main").clientWidth < 150', 'zoomed center pane');
        const boundary = await evaluate(`(() => {
            const bar=document.querySelector(".htp-tabs").getBoundingClientRect();
            const actions=[...document.querySelectorAll(".htp-tabs__action,.htp-tab--action")].map(button=>{
                const r=button.getBoundingClientRect();
                return {label:button.getAttribute("aria-label") || button.title,
                    x:r.x+r.width/2,y:r.y+r.height/2,width:r.width,left:r.left,right:r.right,
                    hit:button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))};
            });
            return {bar:{width:bar.width,left:bar.left,right:bar.right}, actions};
        })()`);

        console.log('zoom boundary', boundary);
        assert.ok(boundary.bar.width >= 100 && boundary.bar.width < 150, 'actual narrow center geometry');
        assert.ok(
            boundary.actions.every(
                (a) => a.width >= 24 && a.left >= boundary.bar.left && a.right <= boundary.bar.right + 1 && a.hit,
            ),
            'all actions visible and hit-testable at 150% zoom: ' + JSON.stringify(boundary),
        );
        await evaluate(`(${selected}).focus()`);
        await key('End', 'End', 35);
        await wait(selectionVisible, 'terminal tab fits at zoom boundary');
        assert.ok(
            await evaluate(`(${selected}).querySelector('.htp-truncate').getBoundingClientRect().width >= 24`),
            'terminal label stays readable at zoom boundary',
        );
        await key('Tab', 'Tab', 9);
        assert.equal(await evaluate('document.activeElement.getAttribute("aria-label")'), 'Close Terminal');
        await key('Tab', 'Tab', 9);
        assert.equal(await evaluate('document.activeElement.getAttribute("aria-label")'), 'New browser');
        await key('Tab', 'Tab', 9);
        assert.equal(await evaluate('document.activeElement.getAttribute("aria-label")'), 'New terminal');
        await key('Tab', 'Tab', 9);
        assert.equal(await evaluate('document.activeElement.title'), '/fixture/repo');
        await key('Enter', 'Enter', 13, 0, '\r');
        await wait('fixture.actions.length===1', 'workspace action reachable by keyboard at zoom boundary');
        assert.deepEqual(await evaluate('fixture.actions.splice(0)'), ['workspace']);

        for (const action of boundary.actions) {
            await window.webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
                type: 'mousePressed',
                x: action.x,
                y: action.y,
                button: 'left',
                clickCount: 1,
            });
            await window.webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
                type: 'mouseReleased',
                x: action.x,
                y: action.y,
                button: 'left',
                clickCount: 1,
            });
        }

        await wait('fixture.actions.length===3', 'all three zoomed actions respond to pointer');
        assert.deepEqual(await evaluate('fixture.actions'), ['browser', 'terminal', 'workspace']);
        assert.deepEqual(externalRequests, []);
        console.log(
            'Editor tabs: readable scrolling, fixed actions, keyboard navigation, close focus and mounted panes passed.',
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
