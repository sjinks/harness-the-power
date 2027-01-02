// Run with: node_modules/.bin/electron test/desktop-sidebar-layout.cjs
// Uses the production React markup and styles, with no runtime or network services.
const assert = require('node:assert/strict');
const console = require('node:console');
const { readFileSync, mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { app, BrowserWindow } = require('electron');
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

const profile = mkdtempSync(join(tmpdir(), 'htp-sidebar-layout-'));
app.setPath('userData', profile);

const focusFixture = `
import { act, createElement, Fragment } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatView } from '/src/renderer/components/ChatView.tsx';
import { DialogHost } from '/src/renderer/components/Dialog.tsx';
import { Sidebar } from '/src/renderer/components/Sidebar.tsx';
import { Toasts } from '/src/renderer/components/Toasts.tsx';
import { AppController } from '/src/renderer/state/controller.ts';
import { useStore } from '/src/renderer/state/store.ts';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const root = createRoot(document.querySelector('main'));
const session = { id: 'session', title: 'Focus test', status: 'idle', updatedAt: '2026-01-01T00:00:00.000Z' };
let response;
let policyResponse;
let controller;
function waitForResponse() {
    response = Promise.withResolvers();
    return response.promise;
}

// Delay only the runtime response. The controller and dialog still drive the real pending and confirmation states.
class TestController extends AppController {
    sessions = [session];
    policyWrites = [];
    permissionRules = { categories: {}, tools: {} };
    policyReads = 0;
    sessionReads = 0;
    get api() {
        const sessionClient = {
            state: async () => ({}),
            listMessages: async () => ({ messages: [] }),
            getPermissions: async () => {
                this.policyReads++;
                return this.permissionRules;
            },
            subscribe: async () => ({ unsubscribe() {} }),
        };
        return {
            mastra: { getAgentController: () => ({ session: () => sessionClient }) },
            resumeSession: async () => undefined,
            goal: async () => null,
            sessionRouting: async () => ({ turns: [] }),
            contextWindow: async () => null,
            runStatus: async () => ({ version: 1, current: null, stops: [] }),
            queuedMessages: async () => [],
            models: async () => ({ models: [], modes: [] }),
            sessions: async () => {
                this.sessionReads++;
                return this.sessions;
            },
            setPermissionPreset: async (id, path, preset) => {
                this.policyWrites.push([id, path ?? null, preset]);
                policyResponse = Promise.withResolvers();
                await policyResponse.promise;
                const policy = preset === 'allow-all' ? 'allow' : 'ask';
                this.permissionRules = {
                    categories: { read: 'allow', edit: 'allow', other: 'allow', execute: policy, mcp: policy },
                    tools: {},
                };
                return { rules: this.permissionRules, externalHostFilesApproved: false };
            },
            markDone: async (_id, _path, done) => {
                const actionResponse = waitForResponse();
                // The runtime serializes this action behind any in-flight preset request.
                await policyResponse?.promise.catch(() => undefined);
                await actionResponse;
                this.sessions = [{ ...session, done }];
            },
            deleteSession: async () => {
                await waitForResponse();
                this.sessions = [];
            },
        };
    }
}

function Fixture({ controller }) {
    const { toasts } = useStore(controller.store);
    return createElement(Fragment, null,
        createElement(Sidebar, { app: controller }),
        createElement(ChatView, { app: controller }),
        createElement(Toasts, { toasts, onDismiss: (id) => controller.dismissToast(id) }),
        createElement('button', { id: 'elsewhere' }, 'Elsewhere'),
        createElement(DialogHost, { app: controller }),
    );
}

let scenario = 0;
const trigger = '[title="Session actions"]';
export const mount = (done = false, active = false) => act(() => {
    policyResponse = undefined;
    controller = new TestController();
    controller.sessions = [{ ...session, done }];
    controller.set({ phase: 'ready', sessions: controller.sessions, activeSessionId: active ? session.id : undefined });
    root.render(createElement(Fixture, { key: ++scenario, controller }));
});
export const click = (selector) => act(() => {
    const button = document.querySelector(selector);
    if (!button) throw new Error('Missing fixture button: ' + selector);
    button.focus();
    button.click();
});
export const choose = (label) => act(() => {
    const item = [...document.querySelectorAll('[role="menuitem"]')]
        .find((button) => button.querySelector('.htp-menu__label .htp-truncate')?.textContent.trim() === label);
    item.focus();
    item.click();
});
export const escape = () => act(() => {
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
});
export const settle = (success = true) => act(() => {
    if (success) {
        response.resolve();
    } else {
        response.reject(new Error('Test runtime rejected the action'));
    }
});
export const settlePolicy = (success = true) => act(() => {
    if (success) {
        policyResponse.resolve();
    } else {
        policyResponse.reject(new Error('Test runtime rejected the preset'));
    }
});
export const readPreset = () => {
    const picker = [...document.querySelectorAll('.htp-composer button')].find((button) =>
        ['Manual permissions', 'Allow all'].includes(button.textContent.trim()));
    return {
        writes: controller.policyWrites,
        policyReads: controller.policyReads,
        sessionReads: controller.sessionReads,
        picker: picker?.textContent.trim(),
        pickerDisabled: picker?.disabled,
        alerts: [...document.querySelectorAll('.htp-toasts [role=alert]')].map((alert) => alert.textContent),
    };
};
export const read = () => {
    const row = document.querySelector('[role="treeitem"]');
    const focused = document.activeElement;
    return {
        focus: focused.getAttribute('aria-label') || focused.title || focused.textContent.trim(),
        bodyFocused: focused === document.body,
        pending: row?.querySelector('[role="status"]')?.textContent ?? null,
        triggerVisible: Boolean(row?.querySelector(trigger)),
        rowVisible: Boolean(row),
        welcomeVisible: Boolean(document.querySelector('.htp-welcome textarea')),
        composerFocused: focused.matches('.htp-composer__input'),
        rowFocused: Boolean(row && focused === row),
    };
};
`;

async function verifySessionActionFocus(window, server) {
    await server.listen();
    await window.loadURL(server.resolvedUrls.local[0]);

    const execute = async (source) => {
        const result = await window.webContents.executeJavaScript(`(async () => {
            try {
                return { ok: true, value: await (${source}) };
            } catch (error) {
                return { ok: false, error: String(error.stack ?? error) };
            }
        })()`);

        if (!result.ok) {
            throw new Error(`Renderer fixture failed: ${source}
${result.error}`);
        }

        return result.value;
    };
    const read = () => execute('fixture.read()');
    const openMenu = () => execute(`fixture.click('[title="Session actions"]')`);
    await execute(`import('/__sidebar-focus.js').then((fixture) => { window.fixture = fixture; })`);

    await execute('fixture.mount()');
    await openMenu();
    await execute(`fixture.choose('Mark as done')`);
    let view = await read();
    assert.equal(view.pending, 'Marking as done…');
    assert.equal(view.triggerVisible, false);
    assert.equal(view.bodyFocused, false, 'the open menu hands off focus when its trigger disappears');
    assert.equal(view.focus, 'Filter sessions');
    await execute('fixture.settle()');
    view = await read();
    assert.equal(view.rowVisible, false, 'archiving moves the row out of Chats');
    assert.equal(view.focus, 'Filter sessions', 'the fallback survives reparenting into collapsed Done');

    await execute('fixture.mount()');
    await openMenu();
    await execute(`fixture.choose('Mark as done')`);
    await execute('fixture.settle(false)');
    view = await read();
    assert.equal(view.triggerVisible, true, 'a failed action restores the row menu');
    assert.equal(view.focus, 'Filter sessions', 'a failed action leaves a usable focus target');

    await execute('fixture.mount(true)');
    await execute(`fixture.click('[aria-expanded="false"]')`);
    await openMenu();
    await execute(`fixture.choose('Move back to chats')`);
    assert.equal((await read()).focus, 'Filter sessions', 'restoring from Done uses the same durable fallback');
    await execute('fixture.settle()');
    assert.equal((await read()).focus, 'Filter sessions', 'the fallback survives reparenting into Chats');

    await execute('fixture.mount()');
    await openMenu();
    await execute(`fixture.choose('Delete')`);
    assert.equal(
        await execute(`document.activeElement.textContent.trim()`),
        'Cancel',
        'destructive confirmation starts on the safe action',
    );
    await execute('fixture.escape()');
    view = await read();
    assert.equal(view.rowFocused, true, 'canceling returns focus to the session');
    assert.equal(view.triggerVisible, true);

    for (const keepFocus of ['Filter sessions', 'Elsewhere']) {
        await execute('fixture.mount(false, true)');
        assert.equal((await read()).welcomeVisible, false, 'deletion starts in the selected chat');
        await openMenu();
        await execute(`fixture.choose('Delete')`);
        await execute(`fixture.click('[role="alertdialog"] button:last-child')`);
        view = await read();
        assert.equal(view.pending, 'Deleting…');
        assert.equal(view.focus, 'Filter sessions', 'confirmed deletion hands off dialog focus');

        if (keepFocus === 'Elsewhere') {
            await execute(`document.querySelector('#elsewhere').focus()`);
        }

        await execute('fixture.settle()');
        view = await read();
        assert.equal(view.rowVisible, false);
        assert.equal(view.welcomeVisible, true, 'deleting the selected session opens the welcome composer');
        assert.equal(view.focus, keepFocus, 'deletion completion does not reclaim focus');
    }

    await execute('fixture.mount()');
    assert.equal((await read()).composerFocused, true, 'ordinary welcome still focuses the composer');
    console.log('PASS: Sidebar session actions preserve focus without reclaiming it on completion');

    const openPermissions = () => execute(`fixture.click('.htp-composer [title^="Commands, MCP tools"]')`);
    await execute('fixture.mount(false, true)');
    await openPermissions();
    await execute(`fixture.choose('Allow all')`);
    let preset = await execute('fixture.readPreset()');
    assert.deepEqual(preset.writes, [['session', null, 'allow-all']]);
    assert.equal(preset.picker, 'Manual permissions', 'the pending preset is not displayed as committed');
    assert.equal(preset.pickerDisabled, true, 'duplicate preset selection is disabled during the request');
    await openMenu();
    await execute(`fixture.choose('Mark as done')`);
    await execute('fixture.settle()');
    assert.equal((await read()).pending, 'Marking as done…', 'archive waits behind the preset');
    await execute('fixture.settlePolicy()');
    preset = await execute('fixture.readPreset()');
    assert.deepEqual(preset.writes, [['session', null, 'allow-all']], 'only one preset request was sent');
    assert.equal((await read()).rowVisible, false, 'archive completes after the preset');
    assert.doesNotMatch(preset.alerts.join(' '), /Changing permissions failed/u);

    await execute('fixture.mount(false, true)');
    const before = await execute('fixture.readPreset()');
    await openPermissions();
    await execute(`fixture.choose('Allow all')`);
    await execute('fixture.settlePolicy(false)');
    preset = await execute('fixture.readPreset()');
    assert.deepEqual(preset.writes, [['session', null, 'allow-all']]);
    assert.equal(preset.picker, 'Manual permissions', 'a rejected preset is not displayed as committed');
    assert.equal(preset.pickerDisabled, false, 'a rejected preset can be retried');
    assert.ok(preset.policyReads > before.policyReads, 'failure refreshes native rules');
    assert.ok(preset.sessionReads > before.sessionReads, 'failure refreshes the session summary');
    assert.match(preset.alerts.join(' '), /Changing permissions failed.*Test runtime rejected the preset/u);
    await openPermissions();
    await execute(`fixture.choose('Allow all')`);
    await execute('fixture.settlePolicy()');
    preset = await execute('fixture.readPreset()');
    assert.deepEqual(preset.writes, [
        ['session', null, 'allow-all'],
        ['session', null, 'allow-all'],
    ]);
    assert.equal(preset.picker, 'Allow all', 'retry displays the committed preset');
    assert.equal(preset.pickerDisabled, false);
    console.log(
        'PASS: Permission preset is one pending request, serializes with archive, and refreshes on failure before retry',
    );
}

async function run() {
    await app.whenReady();
    const { createServer } = await import('vite');
    const server = await createServer({
        configFile: false,
        appType: 'custom',
        server: { host: '127.0.0.1', port: 0, hmr: false },
        plugins: [
            {
                name: 'sidebar-focus-fixture',
                resolveId: (id) => (id === '/__sidebar-focus.js' ? '\0sidebar-focus.js' : undefined),
                load: (id) => (id === '\0sidebar-focus.js' ? focusFixture : undefined),
                configureServer(server) {
                    server.middlewares.use('/', (request, response, next) => {
                        if (request.url !== '/') {
                            return next();
                        }

                        response.setHeader('Content-Type', 'text/html');
                        response.end('<!doctype html><main></main>');
                    });
                },
            },
        ],
    });
    const window = new BrowserWindow({ show: false, width: 800, height: 600 });

    try {
        const { Sidebar } = await server.ssrLoadModule('/src/renderer/components/Sidebar.tsx');
        const { Store } = await server.ssrLoadModule('/src/renderer/state/store.ts');
        const { initialState } = await server.ssrLoadModule('/src/renderer/state/app.ts');
        const updatedAt = new Date(Date.now() - 21 * 60 * 60 * 1000).toISOString();
        const state = {
            ...initialState(),
            phase: 'ready',
            activeSessionId: 'workspace-chat',
            workspaces: ['main', 'fix/reconciliation-scheduling', 'fix/operational-disclosure'].map(
                (branch, index) => ({
                    path: `/projects/workspace-with-an-extremely-long-name-${index}`,
                    branch,
                    trustReasons: [],
                    trusted: false,
                }),
            ),
            sessions: [
                {
                    id: 'quick-chat',
                    title: 'A conversation title long enough to compete with the timestamp',
                    status: 'idle',
                    updatedAt,
                },
                {
                    id: 'workspace-chat',
                    workspacePath: '/projects/workspace-with-an-extremely-long-name-0',
                    title: 'A workspace conversation with a similarly long title',
                    status: 'idle',
                    updatedAt,
                },
            ],
        };
        const markup = renderToStaticMarkup(createElement(Sidebar, { app: { store: new Store(state) } }));
        const css = ['node_modules/cybercore-css/dist/cybercore.min.css', 'src/renderer/app.css']
            .map((path) => readFileSync(path, 'utf8'))
            .join('\n');
        const html = `<style>${css}</style>${markup}`;
        await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
        const results = await window.webContents.executeJavaScript(`(() => {
            const sidebar = document.querySelector('.htp-sidebar');
            const headers = [...document.querySelectorAll('.htp-group--workspace > .htp-group__header')];
            const results = [];
            for (const width of [220, 260, 400]) {
                sidebar.style.width = width + 'px';
                sidebar.style.minWidth = '0';
                for (const header of headers) {
                    const toggle = header.querySelector('.htp-group__toggle');
                    const name = toggle.querySelector('.htp-truncate');
                    const badge = toggle.querySelector('.htp-group__branch');
                    const controls = [...header.querySelectorAll('.htp-icon-button')];
                    const icons = [...toggle.querySelectorAll(':scope > .htp-icon')];
                    const branch = badge.textContent;
                    const bounds = (element) => {
                        const rect = element.getBoundingClientRect();
                        return { left: rect.left, right: rect.right, width: rect.width };
                    };
                    results.push({
                        width, branch,
                        name: bounds(name), badge: bounds(badge), header: bounds(header),
                        controls: controls.map(bounds), icons: icons.map(bounds),
                        clickable: controls.every((control) => {
                            const rect = control.getBoundingClientRect();
                            return control.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
                        }),
                        overflow: getComputedStyle(badge).textOverflow,
                        tooltip: badge.title,
                    });
                }
            }
            return results;
        })()`);
        const times = await window.webContents.executeJavaScript(`(() => {
            const sidebar = document.querySelector('.htp-sidebar');
            const rows = [...sidebar.querySelectorAll('.htp-session')];
            return [220, 260, 400].flatMap((width) => {
                sidebar.style.width = width + 'px';
                return rows.map((row) => {
                    const title = row.querySelector('.htp-session__title');
                    const time = row.querySelector('.htp-session__time');
                    const menu = row.querySelector('.htp-session__menu');
                    const range = document.createRange();
                    range.selectNodeContents(time);
                    const text = range.getBoundingClientRect();
                    const bounds = time.getBoundingClientRect();
                    return {
                        width, label: time.textContent, tooltip: time.title,
                        fits: text.width <= bounds.width + 1,
                        room: title.getBoundingClientRect().width,
                        iconInset: row.firstElementChild.getBoundingClientRect().left - row.getBoundingClientRect().left,
                        disjoint: title.getBoundingClientRect().right <= bounds.left + 1 &&
                            text.right <= menu.getBoundingClientRect().left + 1,
                    };
                });
            });
        })()`);

        assert.equal(results.length, 9);

        for (const result of results) {
            const context = `${result.width}px / ${result.branch}`;
            assert.ok(result.name.width > 15, `workspace name remains visible: ${context}`);
            assert.ok(result.badge.width > 0, `branch remains visible: ${context}`);
            assert.ok(result.name.right <= result.badge.left + 1, `text bounds do not overlap: ${context}`);
            assert.ok(
                result.icons.every((icon) => icon.width >= 13),
                `icons do not shrink: ${context}`,
            );
            assert.ok(result.icons.at(-1).right <= result.name.left + 1, `icons precede text: ${context}`);
            assert.ok(result.badge.right <= result.controls[0].left + 1, `branch avoids controls: ${context}`);
            assert.ok(result.controls.at(-1).right <= result.header.right + 1, `controls fit the header: ${context}`);
            assert.equal(result.clickable, true, `header controls receive pointer input: ${context}`);
            assert.equal(result.overflow, 'ellipsis');
            // The original branch value must remain available even when its rendered text is truncated.
            assert.equal(result.tooltip, result.branch);
        }

        assert.equal(times.length, 6);
        const compactTime = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' }).format(
            -21,
            'hour',
        );

        for (const time of times) {
            assert.equal(time.label, compactTime);
            assert.equal(time.tooltip, new Date(updatedAt).toLocaleString());
            assert.ok(time.fits && time.disjoint && time.room > 15, `session labels fit at ${time.width}px`);
            assert.ok(time.iconInset >= 8, `the session icon clears the accent border at ${time.width}px`);
        }

        console.log('PASS: workspace headers and session timestamps fit at 220, 260, and 400 pixels');
        await verifySessionActionFocus(window, server);
    } finally {
        window.destroy();
        await server.close();
    }
}

run()
    .then(() => app.exit(0))
    .catch((error) => {
        console.error(error);
        app.exit(1);
    });
app.on('quit', () => rmSync(profile, { recursive: true, force: true }));
