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
                        if (req.url === '/preview' || req.url === '/preview?next') {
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
        await evaluate(`{
            const submit = document.querySelector('.htp-browser__toolbar [type="submit"]');
            submit.focus();
            submit.click();
        }`);
        await waitFor(() => guest.getURL() === url && !guest.isLoading(), 'preview navigation');
        await waitFor(() => view.getVisible(), 'native surface visibility');
        assert.ok(
            await evaluate(`{
                const browser = document.querySelector('.htp-browser');
                const pane = browser.parentElement;
                Math.abs(browser.getBoundingClientRect().width - pane.getBoundingClientRect().width) <= 2;
            }`),
            'loaded browser must fill the editor pane width',
        );
        // A denied page link must leave the real page and its unsaved state accessible.
        await guest.executeJavaScript(`{
            window.unsaved = 'keep this draft';
            const link = document.createElement('a');
            link.href = 'mailto:fixture@example.test';
            document.body.append(link);
            link.click();
        }`);
        await waitFor(
            () =>
                evaluate('document.querySelector(".htp-browser__notice")?.textContent.includes("Navigation blocked")'),
            'blocked navigation notice',
        );
        assert.equal(await evaluate('Boolean(document.querySelector(".htp-browser [role=alert]"))'), false);
        assert.equal(view.getVisible(), true);
        assert.equal(await guest.executeJavaScript('window.unsaved'), 'keep this draft');
        assert.equal(guest.getURL(), url);

        await guest.loadURL(url + '?next');
        await waitFor(
            () => evaluate('!document.querySelector("[aria-label=\\"Browser back\\"]").disabled'),
            'preview history',
        );
        owner.show();
        owner.focus();
        // Keep a focused draft during page updates, then resume URL sync after blur.
        await evaluate(`{
            const input = document.querySelector('[aria-label="Browser address"]');
            input.focus();
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'abandoned draft');
            input.dispatchEvent(new Event('input', {bubbles: true}));
        }`);
        await guest.executeJavaScript('document.title = "Updated preview title"');
        await waitFor(
            () =>
                evaluate(
                    'document.querySelector(".htp-browser__status").textContent.includes("Updated preview title")',
                ),
            'page update while editing',
        );
        assert.equal(await evaluate('document.querySelector(".htp-browser__address").value'), 'abandoned draft');
        await evaluate(`{
            const back = document.querySelector('[aria-label="Browser back"]');
            back.focus();
            back.click();
        }`);
        await waitFor(
            () => evaluate(`document.querySelector('.htp-browser__address').value === ${JSON.stringify(url)}`),
            'address synchronization after blur and Back',
        );
        await evaluate('document.querySelector("[aria-label=\\"Browser forward\\"]").click()');
        await waitFor(
            () =>
                evaluate(`document.querySelector('.htp-browser__address').value === ${JSON.stringify(url + '?next')}`),
            'address synchronization on Forward',
        );
        await evaluate('document.querySelector("[aria-label=\\"Browser back\\"]").click()');
        await waitFor(() => guest.getURL() === url, 'history restoration');

        // Instrument geometry at the DOM boundary to detect both frame and mutation work.
        await evaluate(`{
            const surface = document.querySelector('.htp-browser__surface');
            const measure = surface.getBoundingClientRect.bind(surface);
            window.geometryReads = 0;
            surface.getBoundingClientRect = () => {
                window.geometryReads += 1;
                return measure();
            };
            undefined;
        }`);
        await waitFor(() => evaluate('window.geometryReads > 0'), 'active browser geometry tracking');
        await guest.executeJavaScript('window.retained="kept across tabs";window.scrollTo(0,120);');
        const retainedBounds = view.getBounds();
        await evaluate('document.querySelector("[role=tablist] > button[role=tab]").click()');
        await waitFor(() => !view.getVisible(), 'chat tab surface hiding');
        assert.deepEqual(view.getBounds(), retainedBounds, 'hiding for chat must preserve the guest viewport');
        assert.equal(
            await evaluate(`new Promise((resolve) => {
                window.geometryReads = 0;
                document.body.classList.toggle('fixture-mutation');
                requestAnimationFrame(() => requestAnimationFrame(() => resolve(window.geometryReads)));
            })`),
            0,
            'inactive browser must not measure geometry on frames or DOM mutations',
        );
        await evaluate('window.fixture.openTab({kind:"file",path:"/fixture.txt",title:"Fixture file"})');
        await waitFor(
            () =>
                evaluate(
                    'document.querySelector("[role=tab][aria-selected=true]")?.textContent.includes("Fixture file")',
                ),
            'file tab',
        );
        assert.equal(view.getVisible(), false);
        assert.deepEqual(view.getBounds(), retainedBounds, 'hiding for a file must preserve the guest viewport');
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

        for (const overlay of [
            '<div aria-modal="true"></div>',
            '<dialog open></dialog>',
            '<div class="htp-menu--floating"></div>',
            '<div class="cyber-dropdown--open"></div>',
        ]) {
            await evaluate(`{
                document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(overlay)});
                const overlay = document.body.lastElementChild;
                overlay.id = 'fixture-overlay';
                overlay.tabIndex = -1;
                overlay.textContent = 'Overlay controls';
                overlay.focus();
            }`);
            await waitFor(() => !view.getVisible(), 'application overlay surface hiding');

            for (const modifier of ['ctrlKey', 'metaKey']) {
                assert.deepEqual(
                    await evaluate(`{
                        const event = new KeyboardEvent('keydown', {key: 'l', ${modifier}: true, bubbles: true, cancelable: true});
                        document.activeElement.dispatchEvent(event);
                        ({focused: document.activeElement.id, prevented: event.defaultPrevented});
                    }`),
                    { focused: 'fixture-overlay', prevented: false },
                    'address shortcut must leave focus and keyboard handling with the overlay',
                );
            }

            await evaluate('document.getElementById("fixture-overlay").remove()');
            await waitFor(() => view.getVisible(), 'surface restoration after overlay');
        }

        assert.equal(
            await evaluate(`{
                const button = document.querySelector('[aria-label="Expand browser"]');
                button.focus();
                const event = new KeyboardEvent('keydown', {key: 'l', ctrlKey: true, bubbles: true, cancelable: true});
                event.preventDefault();
                button.dispatchEvent(event);
                document.activeElement === button;
            }`),
            true,
            'an already-handled shortcut must not move focus',
        );

        for (const modifier of ['ctrlKey', 'metaKey']) {
            assert.equal(
                await evaluate(`{
                    const overlay = document.createElement('div');
                    overlay.setAttribute('aria-modal', 'true');
                    overlay.hidden = true;
                    document.body.append(overlay);
                    const button = document.querySelector('[aria-label="Expand browser"]');
                    button.focus();
                    button.dispatchEvent(new KeyboardEvent('keydown', {key: 'l', ${modifier}: true, bubbles: true, cancelable: true}));
                    overlay.remove();
                    document.activeElement === document.querySelector('.htp-browser__address');
                }`),
                true,
                'a hidden overlay must not disable the address shortcut',
            );
        }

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

        // The controller must reject a ninth tab before any editor or native view is created.
        for (let count = 1; count <= 8; count++) {
            await evaluate('window.fixture.openBrowser()');
            await waitFor(
                async () =>
                    guestViews().length === count &&
                    (await evaluate('document.querySelectorAll(".htp-browser__address:not([disabled])").length')) ===
                        count,
                `browser ${count} initialization`,
            );
        }

        const fullTabs = await evaluate('window.fixture.state.tabs');
        const activeAtLimit = await evaluate('window.fixture.state.activeTabId');
        await evaluate('window.fixture.openBrowser()');
        assert.deepEqual(await evaluate('window.fixture.state.tabs'), fullTabs, 'the ninth tab must not be created');
        assert.equal(await evaluate('window.fixture.state.activeTabId'), activeAtLimit);
        assert.equal(guestViews().length, 8);
        assert.equal(
            await evaluate('window.fixture.state.toasts.at(-1)?.message'),
            'Close an existing browser before opening more than eight tabs.',
        );
        await evaluate('window.fixture.closeTab(window.fixture.state.activeTabId)');
        await waitFor(() => guestViews().length === 7, 'native browser slot release');
        await evaluate('window.fixture.openBrowser()');
        await waitFor(
            async () =>
                guestViews().length === 8 &&
                (await evaluate('document.querySelectorAll(".htp-browser__address:not([disabled])").length')) === 8,
            'browser initialization after freeing a slot',
        );
        assert.equal(await evaluate('window.fixture.state.tabs.filter((tab) => tab.kind === "browser").length'), 8);
        assert.notEqual(await evaluate('window.fixture.state.activeTabId'), activeAtLimit);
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
