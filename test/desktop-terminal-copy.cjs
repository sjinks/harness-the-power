const assert = require('node:assert/strict');
const console = require('node:console');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout, clearTimeout } = require('node:timers');
const { app, BrowserWindow } = require('electron');

const profile = mkdtempSync(join(tmpdir(), 'htp-terminal-copy-'));
app.setPath('userData', profile);

const fixture = `<!doctype html><div id="root" style="width:600px;height:300px"></div>
<script>window.ready = new Promise((resolve, reject) => {
    window.readyResolve = resolve;
    window.readyReject = reject;
});</script>
<script type="module">
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { flushSync } from 'react-dom';
    import { Terminal } from '@xterm/xterm';
    import TerminalView from '/src/renderer/components/TerminalView.tsx';
    import { AppController } from '/src/renderer/state/controller.ts';

    const output = 'Selected terminal output';
    const copies = [];
    let browserWrites = 0;
    Object.defineProperty(navigator.clipboard, 'writeText', { value: async () => {
        browserWrites += 1;
        throw new DOMException('Write permission denied.', 'NotAllowedError');
    }});

    // Substitute the PTY and clipboard IPC endpoints. xterm still renders and selects real output.
    let receive;
    window.htp = {
        onTerminal(listener) { receive = listener; return () => {}; },
        async terminal({ type, id }) {
            if (type === 'start') receive({ type: 'data', id, data: output });
        },
        async copyText(text) { copies.push(text); },
    };
    const app = new AppController();
    const setEnabled = (enabled) => flushSync(() => app.set({ settings: { terminalCopyOnSelection: enabled } }));
    setEnabled(true);
    const root = createRoot(document.getElementById('root'));
    const open = Terminal.prototype.open;
    let terminal;
    Terminal.prototype.open = function (element) {
        terminal = this;
        return open.call(this, element);
    };
    try {
        flushSync(() => root.render(React.createElement(TerminalView, { app, active: true })));
        await new Promise((resolve) => terminal.write('', resolve));
        window.selectOutput = (enabled, column, length) => {
            setEnabled(enabled);
            terminal.select(column, 0, length);
            const selected = terminal.getSelection();
            terminal.clearSelection();
            return { selected, browserWrites, copies: [...copies] };
        };
        window.readyResolve(true);
    } catch (error) {
        window.readyReject(error);
    } finally {
        Terminal.prototype.open = open;
    }
</script>`;

async function run() {
    await app.whenReady();
    const { createServer } = await import('vite');
    const server = await createServer({
        configFile: false,
        server: { host: '127.0.0.1', port: 0, hmr: false },
        plugins: [
            {
                name: 'terminal-copy-fixture',
                configureServer(vite) {
                    vite.middlewares.use('/terminal-copy', async (_request, response) => {
                        response.setHeader('Content-Type', 'text/html');
                        response.end(await vite.transformIndexHtml('/terminal-copy.html', fixture));
                    });
                },
            },
        ],
    });
    const window = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });

    try {
        await server.listen();
        await window.loadURL(`${server.resolvedUrls.local[0]}terminal-copy`);
        let timer;
        await Promise.race([
            window.webContents.executeJavaScript('window.ready'),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('Terminal fixture did not load')), 15_000);
            }),
        ]).finally(() => clearTimeout(timer));
        const selected = 'Selected terminal output';
        const select = (enabled, column, length) =>
            window.webContents.executeJavaScript(`window.selectOutput(${enabled}, ${column}, ${length})`);

        assert.deepEqual(await select(true, 0, selected.length), { selected, browserWrites: 0, copies: [selected] });
        assert.deepEqual(await select(false, 9, 8), { selected: 'terminal', browserWrites: 0, copies: [selected] });
        assert.deepEqual(await select(true, 18, 6), {
            selected: 'output',
            browserWrites: 0,
            copies: [selected, 'output'],
        });
        console.log('Terminal copy-on-select uses the native clipboard bridge and follows live settings');
    } finally {
        window.destroy();
        await server.close();
    }
}

run().then(
    () => {
        rmSync(profile, { recursive: true, force: true });
        app.quit();
    },
    (error) => {
        console.error(error);
        rmSync(profile, { recursive: true, force: true });
        app.exit(1);
    },
);
