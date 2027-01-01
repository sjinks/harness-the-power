// Run after build:node: electron --no-sandbox --ozone-platform=headless --disable-gpu test/desktop-browser.cjs
const assert = require('node:assert/strict');
const console = require('node:console');
const { randomUUID } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { performance } = require('node:perf_hooks');
const process = require('node:process');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow, session } = require('electron');
const profile = mkdtempSync(join(tmpdir(), 'htp-browser-'));
app.setPath('userData', profile);

async function waitFor(predicate, label) {
    const start = performance.now();

    while (!predicate()) {
        if (performance.now() - start > 10000) throw new Error(`Timed out waiting for ${label}`);
        await delay(10);
    }
}

async function run() {
    await app.whenReady();
    const { BrowserTabs } = await import('../dist/electron/browser.js');
    let firstLoads = 0;
    let slowStarted = false;
    let previewUnavailable = true;
    const server = createServer((req, res) => {
        if (req.url === '/recovery' && previewUnavailable) {
            res.destroy();

            return;
        }

        if (req.url === '/slow') {
            slowStarted = true;

            return;
        }

        if (req.url === '/download') {
            res.setHeader('Content-Disposition', 'attachment; filename="fixture.txt"');
            res.end('must not be saved');

            return;
        }

        res.setHeader('Content-Type', 'text/html');
        res.setHeader('Cache-Control', 'no-store');
        if (req.url === '/one') firstLoads++;
        res.end(
            `<title>${req.url === '/two' ? 'Second' : 'First'} preview</title><h1>${req.url}</h1><a id="next" href="/two">Next</a><a id="download" href="/download">Download</a><div style="height:4000px">Local preview</div>`,
        );
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const owner = new BrowserWindow({
        show: false,
        width: 1000,
        height: 800,
        webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true },
    });
    const other = new BrowserWindow({ show: false });
    const browsers = new BrowserTabs();
    const id = randomUUID();
    const send = (type, extra = {}) => browsers.handle(owner.webContents, owner, { id, type, ...extra });
    const state = () => send('state');

    try {
        await owner.loadURL('data:text/html,<title>Application fixture</title>');
        await session.defaultSession.cookies.set({ url: origin, name: 'app-secret', value: 'private-fixture-cookie' });
        send('open');
        const view = owner.contentView.children.find(
            (child) => child.webContents && child.webContents !== owner.webContents,
        );

        assert.ok(view, 'browser must be a native child view');
        const guest = view.webContents;
        assert.equal(guest.session.isPersistent(), false);
        assert.notEqual(guest.session, session.defaultSession);
        const prefs = guest.getLastWebPreferences();
        assert.equal(prefs.nodeIntegration, false);
        assert.equal(prefs.contextIsolation, true);
        assert.equal(prefs.sandbox, true);
        assert.ok(!prefs.preload, 'web pages must not receive the application preload');
        assert.throws(
            () => browsers.handle(other.webContents, other, { id, type: 'navigate', url: origin }),
            /no longer available/,
        );
        assert.throws(() => send('bounds', { x: 0, y: 0, width: NaN, height: 200, visible: true }));
        send('bounds', { x: 0, y: 0, width: 600, height: 400, visible: true });
        assert.equal(view.getVisible(), true);
        send('navigate', { url: origin + '/one' });
        await waitFor(
            () => !state().loading && state().url.endsWith('/one') && state().title === 'First preview',
            'first local preview',
        );
        assert.equal(await guest.executeJavaScript('document.querySelector("h1").textContent'), '/one');
        const globals = await guest.executeJavaScript(
            '({htp: typeof window.htp, require: typeof require, process: typeof process})',
        );

        assert.deepEqual(globals, { htp: 'undefined', require: 'undefined', process: 'undefined' });
        assert.equal(await guest.executeJavaScript('document.cookie'), '');
        await guest.executeJavaScript(
            'document.cookie="page-cookie=own"; window.retainedMarker="kept"; window.scrollTo(0,150);',
        );
        const retainedBounds = { x: 0, y: 0, width: 600, height: 400 };
        // Headless hosts may expose a 1x0 owner content area; seed a real native
        // viewport so hide requests must preserve meaningful nonzero dimensions.
        view.setBounds(retainedBounds);
        assert.deepEqual(view.getBounds(), retainedBounds);

        for (const hidden of [
            { width: 0, height: 0, visible: false },
            { width: 0, height: 400, visible: true },
            { width: 600, height: 0, visible: true },
        ]) {
            send('bounds', { x: 0, y: 0, ...hidden });
            assert.equal(view.getVisible(), false);
            assert.deepEqual(view.getBounds(), retainedBounds, 'hidden or empty bounds must not resize the page');
        }

        send('bounds', { x: 0, y: 0, width: 600, height: 400, visible: true });
        assert.equal(await guest.executeJavaScript('window.retainedMarker'), 'kept');
        assert.ok(await guest.executeJavaScript('window.scrollY >= 100'));
        assert.equal((await session.defaultSession.cookies.get({ url: origin, name: 'page-cookie' })).length, 0);
        const loaded = firstLoads;
        send('reload');
        await waitFor(() => firstLoads > loaded && !state().loading, 'reload');
        await guest.executeJavaScript('document.querySelector("#next").click()', true);
        await waitFor(() => state().url.endsWith('/two') && !state().loading, 'link navigation');
        assert.equal(state().canGoBack, true);
        send('back');
        await waitFor(() => state().url.endsWith('/one') && !state().loading, 'back navigation');
        assert.equal(state().canGoForward, true);
        send('forward');
        await waitFor(() => state().url.endsWith('/two') && !state().loading, 'forward navigation');
        await guest.executeJavaScript('window.open("https://example.com")', true);
        await waitFor(() => state().notice?.includes('Popups'), 'popup denial');
        assert.equal(BrowserWindow.getAllWindows().length, 2);
        await guest.executeJavaScript('document.querySelector("#download").click()', true);
        await waitFor(() => state().notice?.includes('Downloads'), 'download denial');
        const permission = await guest.executeJavaScript('Notification.requestPermission()');
        assert.equal(permission, 'denied');

        for (const url of ['file:///etc/passwd', 'app://harness', 'javascript:alert(1)', 'data:text/html,bad']) {
            assert.throws(() => send('navigate', { url }), /HTTP|HTTPS/);
        }

        await guest.executeJavaScript(
            'const a=document.createElement("a"); a.href="file:///etc/passwd"; document.body.append(a); a.click();',
        );
        assert.ok(guest.getURL().startsWith(origin));
        assert.equal(await guest.executeJavaScript('document.querySelector("h1").textContent'), '/two');
        send('navigate', { url: 'http://127.0.0.1:1/unavailable' });
        await waitFor(() => !state().loading && Boolean(state().error), 'load failure');
        assert.match(state().error, /failed|ERR_/i);
        send('navigate', { url: origin + '/recovery' });
        await waitFor(
            () => state().url.endsWith('/recovery') && !state().loading && Boolean(state().error),
            'unavailable development preview',
        );
        previewUnavailable = false;
        send('reload');
        await waitFor(
            () => state().url.endsWith('/recovery') && !state().loading && !state().error,
            'development server reload recovery',
        );
        assert.equal(await guest.executeJavaScript('document.querySelector("h1").textContent'), '/recovery');
        send('navigate', { url: origin + '/slow' });
        await waitFor(() => slowStarted && state().loading, 'pending local request');
        send('stop');
        await waitFor(() => !state().loading, 'explicit stop');
        assert.equal(state().error, undefined, 'stopping is not a load failure');
        send('navigate', { url: origin + '/one' });
        await waitFor(() => state().url.endsWith('/one') && !state().loading && !state().error, 'load recovery');
        send('close');
        await waitFor(() => guest.isDestroyed(), 'closed browser destruction');
        assert.ok(!owner.contentView.children.includes(view));
        assert.throws(() => send('state'), /no longer available/);
        // A fresh tab must not inherit a closed tab login/session.
        send('open');
        const fresh = owner.contentView.children.find(
            (child) => child.webContents && child.webContents !== owner.webContents,
        );
        const freshContents = fresh.webContents;
        assert.equal((await freshContents.session.cookies.get({ url: origin })).length, 0);
        browsers.closeFor(owner.webContents.id);
        await waitFor(() => freshContents.isDestroyed(), 'window browser cleanup');
        console.log(
            'Browser native surface: local preview, navigation/history/reload/stop, failure/recovery, retained page/scroll state, isolated cookies/APIs, popup/download/permission/scheme denial and cleanup passed.',
        );
    } finally {
        browsers.closeFor(owner.webContents.id);
        owner.destroy();
        other.destroy();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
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
