// Run after build:node: electron --no-sandbox --ozone-platform=headless --disable-gpu test/desktop-composer-file-context.cjs
const assert = require('node:assert/strict');
const { Buffer } = require('node:buffer');
const console = require('node:console');
const process = require('node:process');
const { URL } = require('node:url');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { app, BrowserWindow } = require('electron');
const home = mkdtempSync(join(tmpdir(), 'htp-composer-context-'));
const workspace = join(home, 'workspace α');
const external = join(home, 'outside-workspace.txt');
const image = join(home, 'outside-workspace.webp');
const webpBase64 = 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA';
mkdirSync(join(workspace, 'nested'), { recursive: true });
writeFileSync(join(workspace, 'α.txt'), 'alpha source\n');
writeFileSync(join(workspace, 'nested/b.txt'), 'nested source\n');
writeFileSync(external, 'external source\n');
writeFileSync(image, Buffer.from(webpBase64, 'base64'));
app.setPath('userData', join(home, 'profile'));

const entry = `
import React, {useState} from 'react';
import {createRoot} from 'react-dom/client';
import {Composer} from '/src/renderer/components/Composer.tsx';
import {AppController} from '/src/renderer/state/controller.ts';
import '/src/renderer/app.css';
const root = ${JSON.stringify(workspace)};
const app = new AppController();
const fixture = window.fixture = {app, sent: [], attempts: 0, collects: 0, failSend: false, failCollect: false};
Object.defineProperty(app, 'api', {value: {
    listDirectory: async (path) => {
        if (path.startsWith('C:')) {
            return path.endsWith('/nested')
                ? [{name: 'b.txt', type: 'file'}]
                : [{name: 'nested', type: 'directory'}];
        }
        return (await fetch('/tree?path=' + encodeURIComponent(path))).json();
    },
    collectFileContext: async (workspacePath, paths) => {
        fixture.collects++;
        if (fixture.hold) await fixture.hold;
        if (fixture.failCollect) throw new Error('Fixture collection failed');
        const response = await fetch('/collect', {method:'POST', body: JSON.stringify({workspacePath, paths})});
        const result = await response.json();
        if (!response.ok) throw new Error(result.error);
        return result;
    },
}});
function Fixture() {
    const [workspacePath, setWorkspace] = useState(root);
    const [run, setRun] = useState({});
    fixture.completeRun = () => setRun({
        modeId: 'agent:planner',
        runStatus: {current: {id: 'completed-plan', state: 'complete', modeId: 'agent:planner'}},
    });
    fixture.setWorkspace = setWorkspace;
    fixture.useTextOnlyModel = () => {
        app.set({models: [{id: 'mock/text-only', hasApiKey: true, modelName: 'text-only', displayName: 'Text only', useCount: 0, inputModalities: ['text']}]});
        setRun((current) => ({...current, modelId: 'mock/text-only'}));
    };
    fixture.clearTextOnlyModel = () => setRun((current) => ({...current, modelId: undefined}));
    fixture.presetRequests ??= [];
    fixture.useLegacyPermissions = () => {
        app.set({sessions: [{id: 'session-a', workspacePath: root}, {id: 'other', externalHostFilesApproved: true}]});
        setWorkspace(root);
        setRun((current) => ({...current, permissions: {categories: {read: 'allow', edit: 'allow', other: 'allow', mcp: 'allow', execute: 'allow'}}}));
    };
    const view = {status: 'live', modeId: 'build', routing: {turns: []}, permissions: {categories:{}}, running: false, submitting: false, queuedMessages: [], ...run};
    const connection = {
        threadId: 'session-a', workspacePath,
        view: {state: view},
        switchMode: async (modeId) => {
            fixture.mode = modeId;
            setRun((current) => ({...current, modeId}));
        },
        setSelection: async ({modelId}) => { fixture.model = modelId; },
        setPermissionPreset: async (preset) => {
            fixture.presetRequests.push(preset);
            const policy = preset === 'allow-all' ? 'allow' : 'ask';
            setRun((current) => ({...current, permissions: {categories: {read: 'allow', edit: 'allow', other: 'allow', mcp: policy, execute: policy}}}));
            return preset === 'allow-all';
        },
        send: async (content, _optimistic, _steer, _queuedId, _disabledTools, images) => {
            fixture.attempts++;
            if (fixture.failSend) throw new Error('Fixture send failed');
            fixture.sent.push(content);
            fixture.sentImages = images;
            fixture.destination = [fixture.mode, fixture.model];
        },
    };
    return React.createElement(Composer, {app, session: {connection, view}, placeholder: 'Prompt'});
}
createRoot(document.getElementById('root')).render(React.createElement(Fixture));
`;

async function run() {
    await app.whenReady();
    const { createServer } = await import('vite');
    const { collectFileContext } = await import('../dist/runtime/file-context.js');
    const { listDirectory } = await import('../dist/runtime/files.js');
    const server = await createServer({
        configFile: false,
        appType: 'custom',
        server: { host: '127.0.0.1', port: 0, hmr: false },
        plugins: [
            {
                name: 'composer-context-fixture',
                resolveId(id) {
                    if (id === '/__fixture.js') return '\0fixture.js';
                },
                load(id) {
                    if (id === '\0fixture.js') return entry;
                },
                configureServer(server) {
                    server.middlewares.use(async (req, res, next) => {
                        const url = new URL(req.url, 'http://localhost');

                        if (url.pathname === '/') {
                            res.setHeader('Content-Type', 'text/html');
                            res.end('<div id="root"></div><script type="module" src="/__fixture.js"></script>');
                        } else if (url.pathname === '/tree') {
                            res.setHeader('Content-Type', 'application/json');
                            res.end(JSON.stringify(listDirectory(url.searchParams.get('path'))));
                        } else if (url.pathname === '/collect') {
                            try {
                                let body = '';
                                for await (const chunk of req) body += chunk;
                                const { workspacePath, paths } = JSON.parse(body);
                                res.setHeader('Content-Type', 'application/json');
                                res.end(JSON.stringify(await collectFileContext(workspacePath, paths)));
                            } catch (error) {
                                res.statusCode = 400;
                                res.end(JSON.stringify({ error: error.message }));
                            }
                        } else {
                            next();
                        }
                    });
                },
            },
        ],
    });
    const window = new BrowserWindow({ show: false, width: 1000, height: 800 });
    window.webContents.on('console-message', (event) => console.error(event.message));

    try {
        await server.listen();
        await window.loadURL(server.resolvedUrls.local[0]);
        const result = await window.webContents.executeJavaScript(`(async () => {
            const check = (condition, message) => { if (!condition) throw new Error(message); };
            const wait = (predicate) => new Promise((resolve, reject) => {
                const observer = new MutationObserver(checkState);
                const poll = setInterval(checkState, 10);
                const timer = setTimeout(() => {clearInterval(poll); observer.disconnect(); reject(new Error('Context UI did not settle: ' + JSON.stringify({attempts: fixture.attempts, sent: fixture.sent.length, value: document.querySelector('textarea').value}) + document.body.innerText));}, 10000);
                function checkState() { if (predicate()) {clearInterval(poll); clearTimeout(timer); observer.disconnect(); resolve();} }
                observer.observe(document.body, {subtree: true, childList: true, attributes: true});
                checkState();
            });
            const button = (label) => [...document.querySelectorAll('button')].find((node) => node.textContent.trim() === label);
            const choose = (name) => [...document.querySelectorAll('dialog label')].find((node) => node.textContent.trim() === name)?.querySelector('input');
            const open = async (readyName = 'α.txt') => {
                button('Add').click();
                await wait(() => document.querySelector('[role="menuitem"]'));
                document.querySelector('[role="menuitem"]').click();
                await wait(() => choose(readyName));
                check(document.querySelector('dialog').contains(document.activeElement), 'picker lacks initial focus');
            };
            await wait(() => button('Add'));
            const input = document.querySelector('textarea');
            const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
            setValue.call(input, 'Explain these sources');
            input.dispatchEvent(new Event('input', {bubbles:true}));
            await open();
            choose('α.txt').click();
            choose('nested').click();
            button('Add context').click();
            await wait(() => document.querySelectorAll('.htp-context-chip').length === 2);
            check(document.querySelector('.htp-composer-files details')?.textContent.includes('nested/b.txt'), 'folder details must show nested files');
            check(input.value === 'Explain these sources', 'context changed editable prompt');
            document.querySelector('[aria-label="Remove context nested"]').click();
            await wait(() => document.querySelectorAll('.htp-context-chip').length === 1);
            check(!document.querySelector('.htp-composer-files details'), 'a direct file must not repeat in a details list');
            await open();
            choose('nested').click();
            fixture.failCollect = true;
            button('Add context').click();
            await wait(() => document.querySelector('dialog [role="alert"]'));
            check(document.querySelector('dialog [role="alert"]').textContent.includes('collection failed'), 'collection failure not visible');
            check(document.querySelectorAll('.htp-context-chip').length === 1, 'failed collection replaced existing selection');
            fixture.failCollect = false;
            let release;
            fixture.hold = new Promise((resolve) => {release = resolve;});
            const before = fixture.collects;
            const add = button('Add context');
            add.click(); add.click();
            await wait(() => document.querySelector('dialog [disabled]') && button('Collecting context…'));
            check(fixture.collects === before + 1, 'duplicate collection submitted');
            check(document.body.innerText.includes('Collecting file context'), 'collection lacks pending feedback');
            button('Cancel').click();
            await wait(() => !document.querySelector('dialog'));
            button('Add').click();
            await wait(() => document.querySelector('[role="menuitem"]'));
            const pendingItem = document.querySelector('[role="menuitem"]');
            check(pendingItem.disabled, 'cancel allowed reopening while collection was pending');
            pendingItem.click();
            check(!document.querySelector('dialog'), 'pending collection reopened a fresh picker');
            input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true}));
            check(fixture.attempts === 0, 'cancel released the composer send guard before collection settled');
            check(fixture.collects === before + 1, 'cancel/reopen duplicated collection');
            button('Add').click();
            release(); fixture.hold = undefined;
            await wait(() => !document.body.innerText.includes('Collecting file context'));
            check(document.querySelectorAll('.htp-context-chip').length === 1, 'cancelled collection replaced prior context');
            await open();
            choose('nested').click();
            button('Add context').click();
            await wait(() => !document.querySelector('dialog'));
            check(document.querySelectorAll('.htp-context-chip').length === 2, 'retry did not restore two selections');
            fixture.setWorkspace('/other workspace');
            await wait(() => !document.querySelector('.htp-context-chip'));
            fixture.setWorkspace(${JSON.stringify(workspace)});
            await wait(() => document.querySelectorAll('.htp-context-chip').length === 2);
            fixture.failSend = true;
            input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles:true, cancelable:true}));
            await wait(() => input.value === 'Explain these sources' && fixture.app.state.toasts.some((toast) => toast.detail?.includes('Fixture send failed')));
            check(document.querySelectorAll('.htp-context-chip').length === 2, 'failed send lost context');
            fixture.failSend = false;
            input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles:true, cancelable:true}));
            input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles:true, cancelable:true}));
            await wait(() => !document.querySelector('.htp-context-chip'));
            check(fixture.sent.length === 1 && fixture.attempts === 2, 'send duplicated or retry failed');
            const submittedPrompt = input.value;
            const backslash = String.fromCharCode(92);
            const windowsRoot = 'C:' + backslash + 'repo';
            const relative = 'nested' + backslash + 'b.txt';
            const scope = JSON.stringify([windowsRoot, 'session-a']);
            fixture.app.set({contextDrafts: new Map([[scope, {
                workspacePath: windowsRoot,
                capturedAt: '2026-01-01T00:00:00Z',
                selections: [relative],
                files: [{path: relative, content: 'snapshot', bytes: 8}],
                excluded: [],
                bytes: 8,
            }]])});
            fixture.setWorkspace(windowsRoot);
            await wait(() => document.querySelector('.htp-context-chip'));
            await open('nested');
            document.querySelector('[aria-label="Browse nested"]').click();
            await wait(() => choose('b.txt'));
            check(choose('b.txt').checked, 'restored nested Windows selection appeared unchecked');
            choose('b.txt').click();
            await wait(() => document.querySelector('dialog summary').textContent.includes('0 selected paths'));
            button('Cancel').click();
            fixture.app.set({
                modes: [
                    {id: 'build', name: 'Agent', kind: 'builtin'},
                    {id: 'agent:planner', name: 'Planner', kind: 'custom-agent', handoffs: [
                        {label: 'Draft implementation', modeId: 'build', prompt: 'Implement the plan.', send: false},
                        {label: 'Send implementation', modeId: 'build', prompt: 'Implement now.', send: true, model: 'mock/alternate'},
                    ]},
                ],
                models: [{id: 'mock/alternate', provider: 'mock', modelName: 'Alternate', hasApiKey: true}],
            });
            check(!button('Draft implementation'), 'handoff shown before a completed plan');
            fixture.completeRun();
            await wait(() => button('Draft implementation'));
            button('Draft implementation').click();
            await wait(() => input.value === 'Implement the plan.' && !button('Draft implementation'));
            check(fixture.mode === 'build' && fixture.sent.length === 1, 'draft handoff sent or failed to switch modes');
            fixture.completeRun();
            await wait(() => button('Send implementation'));
            check(button('Draft implementation').disabled, 'draft handoff can overwrite unsent text');
            const send = button('Send implementation');
            send.click(); send.click();
            await wait(() => fixture.sent.length === 2 && !button('Send implementation'));
            check(fixture.sent[1] === 'Implement now.' && input.value === 'Implement the plan.', 'send handoff changed prompt or lost draft');
            check(JSON.stringify(fixture.destination) === '["build","mock/alternate"]', 'handoff sent before selecting the target');
            fixture.completeRun();
            fixture.app.set({models: []});
            await wait(() => button('Send implementation'));
            const attempts = fixture.attempts;
            button('Send implementation').click();
            await wait(() => fixture.app.state.toasts.some((toast) => toast.message?.includes('Handoff model')));
            check(button('Send implementation') && fixture.attempts === attempts, 'invalid model switched modes or sent a prompt');
            return {sent: fixture.sent[0], prompt: submittedPrompt};
        })()`);

        assert.equal(result.prompt, '');
        assert.ok(result.sent.startsWith('Explain these sources\n\n## Selected file context'));
        const snapshot = JSON.parse(
            result.sent
                .split('\n\n')
                .at(-1)
                .replace(/^```json\n|\n```$/g, ''),
        );

        assert.deepEqual(snapshot.files.map(({ path, content }) => [path, content]).sort(), [
            ['nested/b.txt', 'nested source\n'],
            ['α.txt', 'alpha source\n'],
        ]);
        await window.webContents.executeJavaScript('fixture.setWorkspace(undefined)');
        const debuggerSession = window.webContents.debugger;
        debuggerSession.attach('1.3');

        try {
            const { root } = await debuggerSession.sendCommand('DOM.getDocument');
            const { nodeId } = await debuggerSession.sendCommand('DOM.querySelector', {
                nodeId: root.nodeId,
                selector: 'input[type="file"]',
            });

            await debuggerSession.sendCommand('DOM.setFileInputFiles', { nodeId, files: [external, image] });
        } finally {
            debuggerSession.detach();
        }

        const externalMessage = await window.webContents.executeJavaScript(`(async () => {
            const waitFor = async (predicate) => {
                const deadline = performance.now() + 10000;
                while (!predicate()) {
                    if (performance.now() > deadline) throw new Error('External attachment did not settle');
                    await new Promise((resolve) => setTimeout(resolve, 10));
                }
            };
            await waitFor(() => document.querySelector('[aria-label="Remove attachment outside-workspace.txt"]'));
            await waitFor(() => document.querySelector('[aria-label="Remove attachment outside-workspace.webp"]'));
            const before = fixture.sent.length;
            const textarea = document.querySelector('textarea');
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(textarea, 'Read this attachment');
            textarea.dispatchEvent(new Event('input', { bubbles: true }));
            await waitFor(() => [...document.querySelectorAll('button')].some((button) => button.title === 'Send (Enter)' && !button.disabled));
            fixture.useTextOnlyModel();
            await waitFor(() => document.querySelector('.htp-model-picker button')?.textContent.includes('Text only'));
            const attempts = fixture.attempts;
            textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            await waitFor(() => fixture.app.state.toasts.some((toast) => toast.message === 'This model is configured for text input only.'));
            if (fixture.attempts !== attempts || !document.querySelector('[aria-label="Remove attachment outside-workspace.webp"]')) {
                throw new Error('Blocked image submission sent the prompt or discarded the attachment');
            }
            fixture.clearTextOnlyModel();
            await waitFor(() => !document.querySelector('.htp-model-picker button')?.textContent.includes('Text only'));
            textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            await waitFor(() => fixture.sent.length === before + 1 && !document.querySelector('.htp-context-chip'));
            return fixture.sent.at(-1);
        })()`);
        const externalSnapshot = JSON.parse(
            externalMessage
                .split('\n\n')
                .at(-1)
                .replace(/^```json\n|\n```$/g, ''),
        );

        assert.equal(externalSnapshot.workspacePath, '');
        assert.deepEqual(externalSnapshot.attachments, [
            { name: 'outside-workspace.txt', content: 'external source\n', bytes: 16 },
        ]);
        assert.equal(externalSnapshot.images, undefined, 'image bytes must stay out of the text snapshot');
        assert.deepEqual(await window.webContents.executeJavaScript('fixture.sentImages'), [
            {
                filename: 'outside-workspace.webp',
                mediaType: 'image/webp',
                data: `data:image/webp;base64,${webpBase64}`,
            },
        ]);
        console.log(
            'Composer file context: multi-picker, removable chips, prompt preservation, scoped workspace selections, pending/duplicate suppression, failure/retry and submitted content passed.',
        );

        const preset = await window.webContents.executeJavaScript(`(async () => {
            const wait = async (predicate) => {
                const deadline = performance.now() + 10000;
                while (!predicate()) {
                    if (performance.now() > deadline) throw new Error('Permission preset UI did not settle: ' + document.body.innerText);
                    await new Promise((resolve) => setTimeout(resolve, 10));
                }
            };
            const trigger = (label) => [...document.querySelectorAll('.htp-composer .cyber-dropdown__trigger')]
                .find((node) => node.textContent.trim() === label);
            const item = (label) => [...document.querySelectorAll('.htp-menu--floating [role="menuitem"]')]
                .find((node) => node.textContent.trim().startsWith(label));
            fixture.useLegacyPermissions();
            await wait(() => trigger('Allow all (host files ask)'));
            trigger('Allow all (host files ask)').click();
            await wait(() => item('Allow all'));
            item('Allow all').click();
            await wait(() => trigger('Allow all') && fixture.app.state.sessions[0].externalHostFilesApproved === true);
            trigger('Allow all').click();
            await wait(() => item('Manual permissions'));
            item('Manual permissions').click();
            await wait(() => trigger('Manual permissions') && fixture.app.state.sessions[0].externalHostFilesApproved === false);
            return {requests: fixture.presetRequests, sibling: fixture.app.state.sessions[1].externalHostFilesApproved};
        })()`);

        assert.deepEqual(preset.requests, ['allow-all', 'manual']);
        assert.equal(preset.sibling, true);
        console.log(
            'Composer permission preset: legacy label, explicit Allow All reselection and Manual revocation passed',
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
        rmSync(home, { recursive: true, force: true });
        app.exit(process.exitCode ?? 0);
    });
