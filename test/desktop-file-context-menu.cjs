// Run with: node_modules/.bin/electron --no-sandbox --ozone-platform=headless --disable-gpu test/desktop-file-context-menu.cjs
const assert = require('node:assert/strict');
const console = require('node:console');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { app, BrowserWindow } = require('electron');
const profile = mkdtempSync(join(tmpdir(), 'htp-file-menu-'));
app.setPath('userData', profile);

const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { SecondaryPanel } from '/src/renderer/components/SecondaryPanel.tsx';
import { AppController } from '/src/renderer/state/controller.ts';
import '/src/renderer/app.css';
const root = '/workspace with spaces';
const folder = root + '/src folder';
const app = new AppController();
const entries = new Map([
    [root, [{name: 'Top α.txt', type: 'file'}, {name: 'src folder', type: 'directory'}]],
    [folder, [{name: 'β notes.md', type: 'file'}]],
]);
const fixture = window.fixture = {
    app, requests: [], copied: [],
    emptyRoot: () => { entries.set(root, []); app.filesChanged(); },
};
const parent = (path) => path.slice(0, path.lastIndexOf('/'));
const name = (path) => path.slice(path.lastIndexOf('/') + 1);
// Only HTTP and clipboard are faked. Real prompts, commands, tree/store and menu focus behavior run unchanged.
Object.defineProperty(app, 'api', { value: {
    async gitStatus() { return {isRepo: false, files: []}; },
    async listDirectory(path) { return [...(entries.get(path) ?? [])]; },
    async createEntry(path, type) {
        fixture.requests.push({action: 'create', path, type});
        entries.set(parent(path), [...(entries.get(parent(path)) ?? []), {name: name(path), type}]);
        if (type === 'directory') entries.set(path, []);
    },
    async renameEntry(from, to) {
        fixture.requests.push({action: 'rename', from, to});
        entries.set(parent(from), entries.get(parent(from)).map((entry) => entry.name === name(from) ? {...entry, name: name(to)} : entry));
    },
    async deleteEntry(path) {
        fixture.requests.push({action: 'delete', path});
        entries.set(parent(path), entries.get(parent(path)).filter((entry) => entry.name !== name(path)));
        entries.delete(path);
    },
} });
window.htp = { copyText: async (text) => fixture.copied.push(text) };
app.set({ draft: {...app.state.draft, workspacePath: root} });
let changes = 0;
app.store.subscribe(() => { document.getElementById('status').textContent = String(++changes); });
createRoot(document.getElementById('root')).render(React.createElement(SecondaryPanel, {app}));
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
                name: 'file-menu-fixture',
                resolveId(id) {
                    if (id === '/__file_fixture.js') return '\0file-fixture.js';
                },
                load(id) {
                    if (id === '\0file-fixture.js') return entry;
                },
                configureServer(server) {
                    server.middlewares.use((req, res, next) => {
                        if (req.url !== '/') return next();
                        res.setHeader('Content-Type', 'text/html');
                        res.end(
                            '<div id="root"></div><div id="status" hidden></div><script type="module" src="/__file_fixture.js"></script>',
                        );
                    });
                },
            },
        ],
    });
    const window = new BrowserWindow({ show: false, width: 900, height: 600 });
    window.webContents.on('console-message', (event) => console.error(event.message));

    try {
        await server.listen();
        await window.loadURL(server.resolvedUrls.local[0]);
        // Ozone headless uses a 1x1 native surface; explicitly emulate a desktop viewport for geometry checks.
        window.webContents.enableDeviceEmulation({
            screenPosition: 'desktop',
            screenSize: { width: 900, height: 600 },
            viewPosition: { x: 0, y: 0 },
            viewSize: { width: 900, height: 600 },
            deviceScaleFactor: 1,
            scale: 1,
        });
        const result = await window.webContents.executeJavaScript(`(async () => {
            const wait = (predicate) => new Promise((resolve, reject) => {
                const observer = new MutationObserver(check);
                const timer = setTimeout(() => { observer.disconnect(); reject(new Error('File menu UI did not settle: ' + document.body.innerText)); }, 10000);
                function check() { if (predicate()) { clearTimeout(timer); observer.disconnect(); resolve(); } }
                observer.observe(document.body, {subtree: true, childList: true, attributes: true});
                check();
            });
            const check = (value, message) => { if (!value) throw new Error(message); };
            const button = (label) => [...document.querySelectorAll('button')].find((node) => node.textContent.trim() === label);
            const row = (label) => [...document.querySelectorAll('[role="treeitem"]')].find((node) => node.querySelector('.htp-filerow__name')?.textContent === label);
            const context = (node) => node.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 890, clientY: 590}));
            const key = (node, value, shiftKey = false) => node.dispatchEvent(new KeyboardEvent('keydown', {key: value, shiftKey, bubbles: true, cancelable: true}));
            await wait(() => button('Files'));
            button('Files').click();
            await wait(() => row('Top α.txt'));
            const labelLeft = (label) => row(label).querySelector('.htp-filerow__name').getBoundingClientRect().left;
            check(Math.abs(labelLeft('Top α.txt') - labelLeft('src folder')) < 1, 'sibling files and folders must align');
            const tree = document.querySelector('[role="tree"]');
            const renameInput = () => document.querySelector('.htp-filerow__rename input');
            const editName = (value) => {
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(renameInput(), value);
                renameInput().dispatchEvent(new Event('input', {bubbles: true}));
            };
            tree.focus();
            key(tree, 'F2');
            check(!renameInput(), 'F2 offered to rename the workspace root');
            const backgroundMenu = () => {
                const body = document.querySelector('.htp-secondary__body').getBoundingClientRect();
                const x = body.left + body.width / 2;
                const y = body.bottom - 12;
                const hit = document.elementFromPoint(x, y);
                check(hit && hit.closest('[role="tree"]') === tree, 'blank sidebar space is not covered by the Files tree');
                hit.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: x, clientY: y}));
            };
            backgroundMenu();
            await wait(() => document.querySelector('[role="menu"]'));
            check(!button('Rename') && !button('Delete'), 'workspace root mutation must not be offered');
            const bounds = document.querySelector('[role="menu"]').getBoundingClientRect();
            check(bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight, 'menu is outside viewport: ' + JSON.stringify({left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom, width: innerWidth, height: innerHeight, style: document.querySelector('[role="menu"]').style.cssText}));
            button('New Folder').click();
            await wait(() => window.fixture.app.state.dialogs.length === 1);
            window.fixture.app.answerDialog('new root folder');
            await wait(() => row('new root folder'));
            context(row('src folder'));
            await wait(() => button('New File'));
            button('New File').click();
            await wait(() => window.fixture.app.state.dialogs.length === 1);
            window.fixture.app.answerDialog('new café.md');
            await wait(() => window.fixture.requests.length === 2);
            row('src folder').click();
            await wait(() => row('new café.md'));
            check(labelLeft('new café.md') > labelLeft('src folder'), 'child files must be indented past the parent folder');
            const selected = row('β notes.md');
            selected.focus();
            key(selected, 'F10', true);
            await wait(() => document.querySelector('[role="menu"]'));
            check(document.activeElement === button('New File'), 'keyboard menu lacks initial focus: ' + document.activeElement.outerHTML);
            key(document.activeElement, 'ArrowDown');
            check(document.activeElement === button('New Folder'), 'ArrowDown does not navigate');
            key(document.activeElement, 'End');
            check(document.activeElement === button('Copy Relative Path'), 'End does not select final action');
            key(document.activeElement, 'Home');
            check(document.activeElement === button('New File'), 'Home does not select first action');
            key(document.activeElement, 'Escape');
            await wait(() => !document.querySelector('[role="menu"]'));
            check(document.activeElement === selected, 'Escape does not restore tree focus');
            key(selected, 'ContextMenu');
            await wait(() => button('Copy Full Path'));
            button('Copy Full Path').click();
            await wait(() => window.fixture.copied.length === 1);
            check(window.fixture.copied[0] === '/workspace with spaces/src folder/β notes.md', 'wrong absolute copy target');
            context(selected);
            await wait(() => button('Copy Relative Path'));
            button('Copy Relative Path').click();
            await wait(() => window.fixture.copied.length === 2);
            check(window.fixture.copied[1] === 'src folder/β notes.md', 'wrong relative path');
            selected.click();
            row('Top α.txt').click();
            context(selected);
            await wait(() => button('Rename'));
            button('Rename').click();
            await wait(renameInput);
            check(renameInput().value === 'β notes.md', 'rename targets the wrong entry');
            key(renameInput(), 'Escape');
            await wait(() => !renameInput() && document.activeElement === row('β notes.md'));
            check(window.fixture.requests.length === 2, 'Escape submitted a rename');
            key(document.activeElement, 'F2');
            await wait(renameInput);
            check(!window.fixture.app.state.dialogs.length, 'F2 opened a dialog');
            check(document.activeElement === renameInput() && renameInput().selectionStart === 0 && renameInput().selectionEnd === 'β notes'.length, 'F2 did not focus and select the basename');
            editName('../invalid');
            key(renameInput(), 'Enter');
            await wait(() => document.querySelector('.htp-filerow__rename [role="alert"]')?.textContent.includes('single file or folder name'));
            check(window.fixture.requests.length === 2, 'invalid rename reached the filesystem');
            editName('γ renamed.md');
            key(renameInput(), 'Enter');
            await wait(() => row('γ renamed.md'));
            await wait(() => document.activeElement === row('γ renamed.md'));
            check(window.fixture.app.state.tabs.some((tab) => tab.path === '/workspace with spaces/src folder/γ renamed.md'), 'renamed editor path is stale');
            context(row('γ renamed.md'));
            await wait(() => button('New File'));
            button('New File').click();
            await wait(() => window.fixture.app.state.dialogs.length === 1);
            window.fixture.app.answerDialog('../invalid');
            await wait(() => window.fixture.app.state.toasts.some((toast) => toast.detail?.includes('single file or folder name')));
            check(window.fixture.requests.length === 3, 'invalid name caused a file operation');
            context(row('src folder'));
            await wait(() => button('Delete'));
            button('Delete').click();
            await wait(() => window.fixture.app.state.dialogs.length === 1);
            check(window.fixture.app.state.dialogs[0].message.includes('/workspace with spaces/src folder'), 'deletion does not identify target');
            window.fixture.app.answerDialog(false);
            await wait(() => window.fixture.app.state.dialogs.length === 0);
            check(window.fixture.requests.length === 3 && row('γ renamed.md'), 'cancelled deletion changed the tree');
            context(row('src folder'));
            await wait(() => button('Delete'));
            button('Delete').click();
            await wait(() => window.fixture.app.state.dialogs.length === 1);
            window.fixture.app.answerDialog(true);
            await wait(() => !row('src folder'));
            check(window.fixture.app.state.tabs.length === 1 && window.fixture.app.state.tabs[0].path.endsWith('Top α.txt'), 'deleted subtree editors remain open');
            context(tree);
            await wait(() => document.querySelector('[role="menu"]'));
            document.body.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true}));
            await wait(() => !document.querySelector('[role="menu"]'));
            window.fixture.emptyRoot();
            await wait(() => !row('Top α.txt'));
            backgroundMenu();
            await wait(() => document.querySelector('[role="menu"]'));
            check(!button('Rename') && !button('Delete'), 'empty-tree background must target the workspace root');
            button('New File').click();
            await wait(() => window.fixture.app.state.dialogs.length === 1);
            window.fixture.app.answerDialog(undefined);
            await wait(() => window.fixture.app.state.dialogs.length === 0);
            check(window.fixture.requests.length === 4, 'cancelled empty-root creation mutated files');
            tree.style.minHeight = '1800px';
            tree.focus({preventScroll: true});
            check(tree.getBoundingClientRect().bottom > innerHeight, 'tall tree fixture does not extend beyond the viewport');
            for (const [value, shift] of [['ContextMenu', false], ['F10', true]]) {
                key(tree, value, shift);
                await wait(() => document.querySelector('[role="menu"]'));
                const visible = document.querySelector('[role="menu"]').getBoundingClientRect();
                check(visible.top >= 0 && visible.bottom <= innerHeight && visible.left >= 0 && visible.right <= innerWidth, 'keyboard menu for a tall tree is outside the viewport');
                check(document.activeElement === button('New File'), 'tall tree keyboard menu does not receive focus');
                key(document.activeElement, 'Escape');
                await wait(() => !document.querySelector('[role="menu"]'));
            }
            tree.style.minHeight = '';
            context(tree);
            await wait(() => document.querySelector('[role="menu"]'));
            window.fixture.app.set({draft: {...window.fixture.app.state.draft, workspacePath: '/other workspace'}});
            await wait(() => !document.querySelector('[role="menu"]'));
            return { requests: window.fixture.requests, copied: window.fixture.copied };
        })()`);

        assert.deepEqual(result.requests, [
            { action: 'create', path: '/workspace with spaces/new root folder', type: 'directory' },
            { action: 'create', path: '/workspace with spaces/src folder/new café.md', type: 'file' },
            {
                action: 'rename',
                from: '/workspace with spaces/src folder/β notes.md',
                to: '/workspace with spaces/src folder/γ renamed.md',
            },
            { action: 'delete', path: '/workspace with spaces/src folder' },
        ]);
        console.log(
            'File context menu: pointer/keyboard navigation, root/folder targeting, Unicode paths, rename/delete, cancellation, refresh, tab reconciliation and dismissal passed.',
        );
    } finally {
        window.destroy();
        await server.close();
    }
}

function finish(code) {
    rmSync(profile, { recursive: true, force: true });
    app.exit(code);
}

run().then(
    () => finish(0),
    (error) => {
        console.error(error);
        finish(1);
    },
);
