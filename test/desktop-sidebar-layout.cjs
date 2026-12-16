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

async function run() {
    await app.whenReady();
    const { createServer } = await import('vite');
    const server = await createServer({
        configFile: false,
        server: { middlewareMode: true, hmr: false },
        appType: 'custom',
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
