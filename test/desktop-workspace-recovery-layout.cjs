// Uses the production recovery markup and Electron layout without opening a workspace.
const assert = require('node:assert/strict');
const console = require('node:console');
const { copyFileSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const process = require('node:process');
const { clearTimeout, setTimeout } = require('node:timers');
const { app, BrowserWindow } = require('electron');

const profile = mkdtempSync(join(tmpdir(), 'htp-workspace-recovery-layout-'));
app.setPath('userData', profile);

const fixture = `
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { ChatView } from '/src/renderer/components/ChatView.tsx';
import { initialState } from '/src/renderer/state/app.ts';
import { Store } from '/src/renderer/state/store.ts';

const session = {
    id: 'saved-session',
    title: 'Review https://example.test/projects/' + 'project'.repeat(20),
    workspacePath: '/workspaces/' + 'project'.repeat(20),
};
const store = new Store({ ...initialState(), activeSessionId: session.id, sessions: [session] });
const root = createRoot(document.querySelector('main'));
flushSync(() => root.render(createElement(ChatView, { app: { store } })));
`;

async function run() {
    await app.whenReady();
    const { build } = await import('vite');
    // Bundle the fixture up front so rendering does not depend on Vite's dev dependency optimizer.
    const outDir = join(profile, 'fixture');
    await build({
        configFile: false,
        publicDir: false,
        logLevel: 'error',
        build: {
            outDir,
            minify: false,
            rollupOptions: {
                input: '/__recovery.js',
                output: { format: 'iife', entryFileNames: 'recovery.js' },
            },
        },
        plugins: [
            {
                name: 'workspace-recovery-fixture',
                resolveId(id) {
                    if (id === '/__recovery.js') return '\0workspace-recovery.js';
                },
                load(id) {
                    if (id === '\0workspace-recovery.js') return fixture;
                },
            },
        ],
    });
    copyFileSync(
        join(process.cwd(), 'node_modules/cybercore-css/dist/cybercore.min.css'),
        join(outDir, 'cybercore.css'),
    );
    copyFileSync(join(process.cwd(), 'src/renderer/app.css'), join(outDir, 'app.css'));
    const fixturePage = join(outDir, 'index.html');
    writeFileSync(
        fixturePage,
        '<!doctype html><link rel="stylesheet" href="cybercore.css"><link rel="stylesheet" href="app.css">' +
            '<main class="htp-main__pane"></main><script src="recovery.js"></script>',
    );
    const window = new BrowserWindow({ show: false, width: 1400, height: 600 });

    try {
        await window.loadFile(fixturePage);
        await window.webContents.executeJavaScript('document.fonts.ready.then(() => true)');

        for (const [width, height] of [
            [1280, 500],
            [320, 180],
        ]) {
            const layout = await window.webContents.executeJavaScript(`(() => {
                const pane = document.querySelector('main');
                pane.style.width = '${width}px';
                pane.style.height = '${height}px';
                const screen = pane.firstElementChild;
                screen.scrollTop = 0;
                const bounds = screen.getBoundingClientRect();
                const elements = [...screen.querySelectorAll('h2, p, button')];
                const boxes = elements.map((element) => element.getBoundingClientRect());
                const textFits = elements.every((element) => {
                    const text = document.createRange();
                    text.selectNodeContents(element);
                    return [...text.getClientRects()].every((rect) => rect.left >= bounds.left && rect.right <= bounds.right);
                });
                const titleReachable = boxes[0].top >= bounds.top;
                screen.scrollTop = screen.scrollHeight;
                const retryReachable = elements.at(-1).getBoundingClientRect().bottom <= bounds.bottom;
                return {
                    count: boxes.length,
                    stacked: boxes.slice(1).every((box, index) => box.top >= boxes[index].bottom),
                    textFits, titleReachable, retryReachable,
                };
            })()`);
            const context = `${width} × ${height}`;
            assert.equal(layout.count, 4, `all recovery elements render at ${context}`);
            assert.ok(layout.stacked, `title, instructions, and retry stack at ${context}`);
            assert.ok(layout.textFits, `the long title and path wrap within the pane at ${context}`);
            assert.ok(layout.titleReachable && layout.retryReachable, `the whole stack is reachable at ${context}`);
        }

        console.log('PASS: workspace recovery content wraps and remains reachable');
    } finally {
        window.destroy();
    }
}

const deadline = setTimeout(() => {
    console.error('Workspace recovery layout fixture timed out');
    app.exit(1);
}, 30_000).unref();

run()
    .finally(() => clearTimeout(deadline))
    .then(() => app.exit(0))
    .catch((error) => {
        console.error(error);
        app.exit(1);
    });
app.on('quit', () => rmSync(profile, { recursive: true, force: true }));
