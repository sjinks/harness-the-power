// Run after build:node: electron --no-sandbox --ozone-platform=headless --disable-gpu test/desktop-browser-ui.cjs
const assert = require('node:assert/strict');
const console = require('node:console');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { performance } = require('node:perf_hooks');
const process = require('node:process');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow, ipcMain } = require('electron');
const profile = mkdtempSync(join(tmpdir(), 'htp-browser-ui-'));
app.setPath('userData', profile);
const entry = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {EditorArea} from '/src/renderer/components/EditorArea.tsx';
import {AppController} from '/src/renderer/state/controller.ts';
import '/src/renderer/app.css';
const app = window.fixture = new AppController();
// File I/O is held at the transport boundary; this fixture verifies pane switching, not Monaco loading.
Object.defineProperty(app, 'api', {value: {readFile: () => new Promise(() => {})}});
app.set({phase:'ready'});
createRoot(document.getElementById('root')).render(React.createElement(React.StrictMode, null, React.createElement(EditorArea, {app})));
`;

async function waitFor(predicate, label) {
    const start = performance.now();
    while (!(await predicate())) {
        if (performance.now() - start > 15000) throw new Error('Timed out waiting for ' + label);
        await delay(10);
    }
}

async function run() {
    await app.whenReady();
    const { createServer } = await import('vite');
    const { BrowserTabs } = await import('../dist/electron/browser.js');
    const browsers = new BrowserTabs();
    const server = await createServer({
        configFile: false,
        appType: 'custom',
        server: { host: '127.0.0.1', port: 0, hmr: false },
        plugins: [
            {
                name: 'browser-ui-fixture',
                resolveId(id) {
                    if (id === '/__fixture.js') return '\0browser-ui-fixture.js';
                },
                load(id) {
                    if (id === '\0browser-ui-fixture.js') return entry;
                },
                configureServer(server) {
                    server.middlewares.use((req, res, next) => {
                        if (req.url === '/preview') {
                            res.setHeader('Content-Type', 'text/html');
                            res.end(
                                '<title>Local UI preview</title><h1>Preview</h1><div style="height:4000px">Body</div>',
                            );
                        } else if (req.url === '/') {
                            res.setHeader('Content-Type', 'text/html');
                            res.end(
                                '<style>#root {height:100vh;width:100vw} .htp-main {height:100%}</style><div id="root"></div><script type="module" src="/__fixture.js"></script>',
                            );
                        } else next();
                    });
                },
            },
        ],
    });
    const owner = new BrowserWindow({
        show: false,
        width: 1000,
        height: 800,
        webPreferences: {
            preload: join(process.cwd(), 'dist/electron/preload.cjs'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            backgroundThrottling: false,
        },
    });
    const ownerId = owner.webContents.id;
    owner.webContents.on('console-message', (event) => console.error(event.message));
    // Use the real sandboxed preload and browser manager. The fixture supplies only the main-window IPC boundary.
    ipcMain.handle('htp:browser', (event, payload) => {
        const frame = event.senderFrame;
        const main = owner.webContents.mainFrame;
        if (
            event.sender !== owner.webContents ||
            frame?.processId !== main.processId ||
            frame.routingId !== main.routingId
        )
            throw new Error('Untrusted browser-control caller');
        return browsers.handle(event.sender, owner, payload);
    });
    const evaluate = (code) => owner.webContents.executeJavaScript(code);
    const guestViews = () =>
        owner.contentView.children.filter((child) => child.webContents && child.webContents !== owner.webContents);
    try {
        await server.listen();
        await owner.loadURL(server.resolvedUrls.local[0]);
        owner.webContents.enableDeviceEmulation({
            screenPosition: 'desktop',
            screenSize: { width: 1000, height: 800 },
            viewPosition: { x: 0, y: 0 },
            viewSize: { width: 1000, height: 800 },
            deviceScaleFactor: 1,
            scale: 1,
        });
        await waitFor(
            () => evaluate('Boolean(document.querySelector("[aria-label=\\"New browser\\"]"))'),
            'new browser control',
        );
        await evaluate('document.querySelector("[aria-label=\\"New browser\\"]").click()');
        await waitFor(
            () => evaluate('Boolean(document.querySelector("[aria-label=\\"Browser address\\"]:not([disabled])"))'),
            'browser initialization',
        );
        await waitFor(() => guestViews().length === 1, 'StrictMode browser cleanup');
        const view = guestViews()[0];
        const guest = view.webContents;
        const url = server.resolvedUrls.local[0] + 'preview';
        await evaluate(`{
            const input=document.querySelector('[aria-label="Browser address"]');
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(url)});
            input.dispatchEvent(new Event('input',{bubbles:true}));
        }`);
        await evaluate('document.querySelector(".htp-browser__toolbar").requestSubmit()');
        await waitFor(() => guest.getURL() === url && !guest.isLoading(), 'preview navigation');
        await waitFor(() => view.getVisible(), 'native surface visibility');
        await guest.executeJavaScript('window.retained="kept across tabs";window.scrollTo(0,120);');
        await evaluate('document.querySelector("[role=tablist] > button[role=tab]").click()');
        await waitFor(() => !view.getVisible(), 'chat tab surface hiding');
        await evaluate('window.fixture.openTab({kind:"file",path:"/fixture.txt",title:"Fixture file"})');
        await waitFor(
            () =>
                evaluate(
                    'document.querySelector("[role=tab][aria-selected=true]")?.textContent.includes("Fixture file")',
                ),
            'file tab',
        );
        assert.equal(view.getVisible(), false);
        await evaluate(
            '[...document.querySelectorAll(".htp-tab__select")].find((node)=>node.textContent.trim()==="Browser").click()',
        );
        await waitFor(() => view.getVisible(), 'browser tab reactivation');
        assert.equal(guestViews()[0].webContents, guest);
        assert.equal(await guest.executeJavaScript('window.retained'), 'kept across tabs');
        assert.ok(await guest.executeJavaScript('window.scrollY >= 100'));
        await evaluate('document.querySelector("[aria-label=\\"Expand browser\\"]").click()');
        await waitFor(() => evaluate('Boolean(document.querySelector(".htp-browser--expanded"))'), 'browser expansion');
        await evaluate('document.querySelector("[aria-label=\\"Restore browser size\\"]").click()');
        await waitFor(() => evaluate('!document.querySelector(".htp-browser--expanded")'), 'browser size restoration');
        await evaluate(
            'const overlay=document.createElement("div"); overlay.id="fixture-modal";overlay.setAttribute("aria-modal","true");document.body.append(overlay)',
        );
        await waitFor(() => !view.getVisible(), 'application modal surface hiding');
        await evaluate('document.getElementById("fixture-modal").remove()');
        await waitFor(() => view.getVisible(), 'surface restoration after modal');
        guest.focus();
        guest.sendInputEvent({ type: 'keyDown', keyCode: 'L', modifiers: ['control'] });
        await waitFor(
            () => evaluate('document.activeElement?.getAttribute("aria-label")==="Browser address"'),
            'guest Ctrl+L address focus',
        );
        await evaluate(`{
            const input=document.querySelector('[aria-label="Browser address"]');
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'javascript:alert(1)');
            input.dispatchEvent(new Event('input',{bubbles:true}));
        }`);
        await evaluate('document.querySelector(".htp-browser__toolbar").requestSubmit()');
        await waitFor(
            () => evaluate('Boolean(document.querySelector(".htp-browser [role=alert]"))'),
            'accessible address error',
        );
        assert.equal(guest.getURL(), url);
        await evaluate('document.querySelector("[aria-label=\\"Close Browser\\"]").click()');
        await waitFor(() => guest.isDestroyed() && guestViews().length === 0, 'browser tab destruction');
        console.log(
            'Browser UI: real preload/native view, StrictMode initialization, address navigation, chat/file tab retention, expansion, modal layering, guest keyboard focus, accessible errors and close cleanup passed.',
        );
    } finally {
        browsers.closeFor(ownerId);
        owner.destroy();
        ipcMain.removeHandler('htp:browser');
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
