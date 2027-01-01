// Real FileEditor, Monaco, tabs and commands; only filesystem/LSP transport is replaced.
const assert = require('node:assert/strict');
const console = require('node:console');
const { createReadStream, existsSync, mkdtempSync, rmSync, statSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { extname, join, resolve, sep } = require('node:path');
const process = require('node:process');
const { URL } = require('node:url');
const { app, BrowserWindow } = require('electron');

const profile = mkdtempSync(join(tmpdir(), 'htp-editor-rename-'));
app.setPath('userData', profile);
const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { EditorArea } from '/src/renderer/components/EditorArea.tsx';
import { AppController } from '/src/renderer/state/controller.ts';
import { runFileCommand } from '/src/renderer/lib/file-commands.ts';
import { loadMonaco } from '/src/renderer/monaco/loader.ts';
import '/src/renderer/app.css';
const app = new AppController();
const initial = Array.from({length: 160}, (_, index) => 'const value' + index + ' = ' + index + ';').join('\\n');
const original = '/project/pkg/src/a.txt';
const files = new Map([[original, initial]]);
const fixture = window.fixture = { app, initial, files, queries: [], writes: [], pendingDiagnostics: [], runFileCommand };
Object.defineProperty(app, 'api', {value: {
    async readFile(path) {
        if (!files.has(path)) throw new Error('Missing fixture file: ' + path);
        const content = files.get(path);
        return {path, content, encoding: 'utf8', size: content.length, truncated: false};
    },
    async writeFile(path, content) { files.set(path, content); fixture.writes.push({path, content}); },
    async renameEntry(from, to) {
        for (const [path, content] of [...files]) {
            if (path === from || path.startsWith(from + '/')) {
                files.delete(path);
                files.set(to + path.slice(from.length), content);
            }
        }
    },
    async lsp(query) {
        fixture.queries.push(query);
        if (fixture.deferDiagnostics && query.kind === 'diagnostics') {
            return new Promise((resolve) => fixture.pendingDiagnostics.push({query, resolve}));
        }
        return {kind: 'diagnostics', diagnostics: []};
    },
    async gitStatus() { return {entries: []}; },
}});
await app.openFile(original, '/project', 'pkg/src/a.txt');
createRoot(document.getElementById('root')).render(React.createElement(EditorArea, {app}));
fixture.monaco = await loadMonaco();
`;

async function run() {
    await app.whenReady();
    const { createServer } = await import('vite');
    // Serve the actual AMD bundle and worker bytes without Vite transforming them.
    const monacoDirectory = join(process.cwd(), 'node_modules/monaco-editor/min');
    const server = await createServer({
        configFile: false,
        publicDir: false,
        root: process.cwd(),
        appType: 'custom',
        server: { host: '127.0.0.1', port: 0, hmr: false },
        plugins: [
            {
                name: 'editor-rename-fixture',
                resolveId(id) {
                    if (id === '/__editor_rename.js') return '\0editor-rename.js';
                },
                load(id) {
                    if (id === '\0editor-rename.js') return entry;
                },
                configureServer(server) {
                    server.middlewares.use((request, response, next) => {
                        if (request.url?.startsWith('/vendor/monaco/')) {
                            const pathname = new URL(request.url, 'http://localhost').pathname;
                            const file = resolve(monacoDirectory, pathname.slice('/vendor/monaco/'.length));

                            if (
                                !file.startsWith(monacoDirectory + sep) ||
                                !existsSync(file) ||
                                !statSync(file).isFile()
                            ) {
                                response.writeHead(404).end();

                                return;
                            }

                            const types = { '.js': 'application/javascript', '.css': 'text/css', '.ttf': 'font/ttf' };
                            response.setHeader('Content-Type', types[extname(file)] ?? 'application/octet-stream');
                            createReadStream(file).pipe(response);

                            return;
                        }

                        if (request.url !== '/') return next();
                        response.setHeader('Content-Type', 'text/html');
                        response.end(
                            '<style>#root {display:flex;height:100vh;width:100vw}</style><div id="root"></div><script type="module" src="/__editor_rename.js"></script>',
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
                const deadline = performance.now() + 15000;
                const check = () => {
                    if (predicate()) return resolve();
                    if (performance.now() >= deadline) return reject(new Error('Editor fixture did not settle: ' + document.body.innerText));
                    setTimeout(check, 10);
                };
                check();
            });
            const check = (value, message) => { if (!value) throw new Error(message); };
            await wait(() => window.fixture?.monaco?.editor.getEditors().length === 1);
            const f = window.fixture;
            const active = () => f.monaco.editor.getEditors()[0];
            const tabId = f.app.state.activeTabId;
            active().pushUndoStop();
            active().executeEdits('fixture', [{range: new f.monaco.Range(1, 1, 1, 1), text: '// unsaved edit\\n'}]);
            active().pushUndoStop();
            active().setPosition({lineNumber: 90, column: 5});
            active().setScrollTop(1000);
            const before = {position: active().getPosition(), scroll: active().getScrollTop(), content: active().getValue()};
            const rename = async (path, type, name) => {
                const pending = f.runFileCommand(f.app, {path, type, workspacePath: '/project/pkg'}, 'rename');
                f.app.answerDialog(name);
                await pending;
                await wait(() => document.querySelector('.htp-file__path')?.textContent.includes(f.app.state.tabs[0].path));
            };
            await rename('/project/pkg/src', 'directory', 'lib');
            check(f.app.state.activeTabId === tabId, 'rename changed active tab identity');
            check(active().getValue() === before.content, 'folder rename lost unsaved text');
            check(JSON.stringify(active().getPosition()) === JSON.stringify(before.position), 'folder rename reset the cursor');
            check(Math.abs(active().getScrollTop() - before.scroll) <= 1, 'folder rename reset scrolling');
            active().trigger('fixture', 'undo', null);
            check(active().getValue() === f.initial, 'folder rename lost undo history');
            active().trigger('fixture', 'redo', null);
            check(active().getValue() === before.content, 'folder rename lost redo history');
            // Workspace LSP diagnostics must not disable Monaco's language-wide validation.
            const defaults = f.monaco.typescript.typescriptDefaults;
            const options = JSON.stringify(defaults.getDiagnosticsOptions());
            await rename('/project/pkg/lib/a.txt', 'file', 'renamed.ts');
            await wait(() => active().getModel().getLanguageId() === 'typescript');
            check(JSON.stringify(defaults.getDiagnosticsOptions()) === options, 'workspace editor changed global TypeScript diagnostics');
            await rename('/project/pkg/lib/renamed.ts', 'file', 'renamed.md');
            await wait(() => active().getModel().getLanguageId() === 'markdown');
            check(active().getValue() === before.content, 'file rename lost text');
            await wait(() => f.queries.some((query) => query.path === 'pkg/lib/renamed.md'));
            const query = f.queries.find((query) => query.path === 'pkg/lib/renamed.md');
            check(query.workspacePath === '/project' && query.content === before.content, 'renamed file uses the wrong LSP workspace or buffer');
            document.querySelector('.htp-file__dirty').click();
            await wait(() => f.writes.length === 1);
            check(f.writes[0].path === '/project/pkg/lib/renamed.md' && f.writes[0].content === before.content, 'save after rename uses the old path or drops edits');
            active().trigger('fixture', 'undo', null);
            check(active().getValue() === f.initial, 'file rename or save lost undo history');
            f.files.set('/project/pkg/src/a.txt', 'new file at the old path');
            await f.app.openFile('/project/pkg/src/a.txt', '/project', 'pkg/src/a.txt');
            await wait(() => f.monaco.editor.getEditors().length === 2);
            check(f.monaco.editor.getEditors().some((editor) => editor.getValue() === 'new file at the old path'), 'old path collides with the renamed model');

            // Resolve the newer diagnostic first; an older response must not replace it.
            const editor = f.monaco.editor.getEditors().find((item) => item.getValue() === 'new file at the old path');
            const model = editor.getModel();
            f.deferDiagnostics = true;
            editor.executeEdits('fixture', [{range: new f.monaco.Range(1, 1, 1, 1), text: 'first '}]);
            await wait(() => f.pendingDiagnostics.some(({query}) => query.content.startsWith('first ')));
            editor.executeEdits('fixture', [{range: new f.monaco.Range(1, 1, 1, 1), text: 'second '}]);
            await wait(() => f.pendingDiagnostics.some(({query}) => query.content.startsWith('second first ')));
            const respond = (prefix, message) => f.pendingDiagnostics.find(({query}) => query.content.startsWith(prefix))
                .resolve({kind: 'diagnostics', diagnostics: [{line: 1, character: 1, severity: 'error', message}]});
            respond('second first ', 'new diagnostic');
            await wait(() => f.monaco.editor.getModelMarkers({resource: model.uri}).some((marker) => marker.message === 'new diagnostic'));
            respond('first ', 'stale diagnostic');
            await new Promise((resolve) => setTimeout(resolve, 100));
            check(f.monaco.editor.getModelMarkers({resource: model.uri}).every((marker) => marker.message !== 'stale diagnostic'), 'late diagnostics replaced the current result');
            return {tabs: f.app.state.tabs.map(({id, path, relativePath}) => ({id, path, relativePath})), writes: f.writes.length};
        })()`);

        assert.equal(result.tabs.length, 2);
        assert.equal(result.tabs[0].path, '/project/pkg/lib/renamed.md');
        assert.equal(result.tabs[0].relativePath, 'pkg/lib/renamed.md');
        assert.equal(result.writes, 1);
        console.log(
            'Editor rename: unsaved text, undo/redo, cursor, scrolling, language, LSP, save path and reopening passed',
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
