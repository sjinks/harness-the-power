// Real React dialog/controller in Electron, with no provider or filesystem services.
const assert = require('node:assert/strict');
const console = require('node:console');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { clearTimeout, setTimeout } = require('node:timers');
const { app, BrowserWindow } = require('electron');

const profile = mkdtempSync(join(tmpdir(), 'htp-dialog-'));
app.setPath('userData', profile);

const fixture = `
import { createElement, Fragment, StrictMode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { DialogHost } from '/src/renderer/components/Dialog.tsx';
import { AppController } from '/src/renderer/state/controller.ts';
import 'cybercore-css/dist/cybercore.min.css';
import '/src/renderer/app.css';

const controller = new AppController();
const answers = [];
function Fixture() {
    return createElement(Fragment, null,
        createElement('button', {id: 'outside'}, 'Outside'),
        createElement(DialogHost, { app: controller })
    );
}
const root = createRoot(document.querySelector('main'));
flushSync(() => root.render(createElement(StrictMode, null, createElement(Fixture))));
export function ask(request) {
    flushSync(() => {
        const result = request.kind === 'text' ? controller.askText(request)
            : request.kind === 'choice' ? controller.choose(request) : controller.confirm(request);
        result.then((answer) => answers.push([request.title, answer ?? null]));
    });
}
export function read() {
    const box = document.querySelector('.htp-dialog__box');
    const field = box?.querySelector('input,textarea');
    return {
        title: box?.querySelector('h2').textContent ?? null,
        value: field?.value ?? null,
        focus: document.activeElement?.id === 'outside' ? 'outside'
            : document.activeElement === field ? 'field' : document.activeElement?.textContent.trim(),
        inside: box?.contains(document.activeElement) ?? false,
        disabled: box?.querySelector('button:last-child').disabled ?? null,
        answers: [...answers],
    };
}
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
                name: 'dialog-fixture',
                resolveId: (id) => (id === '/__dialog.js' ? '\\0dialog.js' : undefined),
                load: (id) => (id === '\\0dialog.js' ? fixture : undefined),
                configureServer(server) {
                    server.middlewares.use((request, response, next) => {
                        if (request.url !== '/') return next();
                        response.setHeader('Content-Type', 'text/html');
                        response.end('<!doctype html><main></main>');
                    });
                },
            },
        ],
    });
    const window = new BrowserWindow({ show: false, width: 800, height: 600 });
    const execute = (source) => window.webContents.executeJavaScript(source);
    const read = () => execute('fixture.read()');
    const ask = (request) => execute(`fixture.ask(${JSON.stringify(request)})`);
    const waitFor = async (predicate) => {
        const deadline = Date.now() + 3000;

        do {
            const state = await read();
            if (predicate(state)) return state;
            await new Promise((resolve) => setTimeout(resolve, 20));
        } while (Date.now() < deadline);

        throw new Error('Dialog did not settle: ' + JSON.stringify(await read()));
    };

    try {
        await server.listen();
        await window.loadURL(server.resolvedUrls.local[0]);
        await execute("import('/__dialog.js').then((module) => { window.fixture = module; })");
        window.webContents.debugger.attach('1.3');
        // A hidden window may be inactive under Xvfb, which suppresses native Tab traversal.
        await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
        assert.equal(await execute('document.hasFocus()'), true);

        const key = async (key, keyCode, modifiers = 0) => {
            const params = { key, code: key, windowsVirtualKeyCode: keyCode, modifiers };
            await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
                type: 'keyDown',
                ...params,
                ...(key === 'Enter' ? { text: '\r' } : {}),
            });
            await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...params });
        };
        const insert = (text) => window.webContents.debugger.sendCommand('Input.insertText', { text });
        await execute("document.querySelector('#outside').focus()");
        await ask({ kind: 'text', title: 'First', label: 'Name' });
        assert.equal((await read()).focus, 'field');
        assert.equal((await read()).disabled, true);
        await key('Enter', 13);
        assert.equal((await read()).title, 'First', 'Enter must not submit an empty name');
        await insert('   ');
        await waitFor((state) => state.value === '   ');
        await key('Enter', 13);
        assert.equal((await read()).title, 'First', 'whitespace-only names cannot be submitted');
        await execute("document.querySelector('.htp-dialog__box input').select()");
        await insert('Edited name');
        await waitFor((state) => state.value === 'Edited name');
        await ask({ kind: 'text', title: 'Second', label: 'Name', value: 'Untouched' });
        assert.equal((await read()).value, 'Edited name', 'queuing another dialog must not erase typed text');
        assert.equal((await read()).focus, 'field');
        await execute("document.querySelector('#outside').focus()");
        assert.equal((await read()).inside, true, 'background controls cannot take focus');
        await key('Tab', 9);
        await waitFor((state) => state.focus === 'Cancel');
        await key('Tab', 9);
        await waitFor((state) => state.focus === 'OK');
        await key('Tab', 9, 8);
        await waitFor((state) => state.focus === 'Cancel');
        await key('Enter', 13);
        let state = await waitFor((state) => state.title === 'Second');
        assert.deepEqual(state.answers, [['First', null]], 'Enter on Cancel must cancel, not submit the field');
        assert.equal(state.value, 'Untouched');
        await key('Enter', 13);
        state = await waitFor((state) => state.title === null);
        assert.deepEqual(state.answers, [
            ['First', null],
            ['Second', 'Untouched'],
        ]);
        assert.equal(state.focus, 'outside', 'closing restores focus when the opener survives');
        await ask({
            kind: 'confirm',
            title: 'Danger',
            message: 'Delete permanently?',
            danger: true,
            confirmLabel: 'Delete',
        });
        assert.equal((await read()).focus, 'Cancel', 'destructive confirmations start on the safe action');
        await key('Enter', 13);
        state = await waitFor((state) => state.title === null);
        assert.deepEqual(state.answers.at(-1), ['Danger', false]);
        await ask({ kind: 'text', title: 'Notes', label: 'Notes', multiline: true, value: 'Note' });
        await key('Enter', 13);
        assert.equal((await read()).title, 'Notes', 'multiline Enter inserts a newline');
        await key('Escape', 27);
        state = await waitFor((state) => state.title === null);
        assert.deepEqual(state.answers.at(-1), ['Notes', null]);
        await ask({ kind: 'text', title: 'Save notes', label: 'Notes', multiline: true, value: 'Saved' });
        await key('Enter', 13, 2);
        state = await waitFor((state) => state.title === null);
        assert.deepEqual(state.answers.at(-1), ['Save notes', 'Saved']);
        await ask({ kind: 'choice', title: 'Pick', choices: [{ value: 'one', label: 'First' }] });
        await execute("document.querySelector('.htp-dialog__box button:last-child').click()");
        state = await waitFor((state) => state.title === null);
        assert.deepEqual(state.answers.at(-1), ['Pick', 'one']);
        console.log('PASS: dialog queue, modal focus, keyboard submit/cancel, and safe destructive defaults');
    } finally {
        window.destroy();
        await server.close();
    }
}

const timeout = setTimeout(() => {
    console.error('Dialog test timed out');
    app.exit(1);
}, 30000);

run()
    .then(() => app.exit(0))
    .catch((error) => {
        console.error(error);
        app.exit(1);
    })
    .finally(() => {
        clearTimeout(timeout);
        rmSync(profile, { recursive: true, force: true });
    });
