const assert = require('node:assert/strict');
const console = require('node:console');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { performance } = require('node:perf_hooks');
const process = require('node:process');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow } = require('electron');

const profile = mkdtempSync(join(tmpdir(), 'htp-telegram-settings-'));
app.setPath('userData', profile);

const initialFailures = [
    { id: 'old', threadId: 'telegram:123', message: 'Older reply', reason: 'permanent' },
    { id: 'new', threadId: 'telegram:456', message: 'Newer reply', reason: 'exhausted' },
];
const refreshedReply = 'Recovered reply\n<em>Literal text</em>';
const refreshedFailures = [{ id: 'refresh', threadId: 'telegram:789', message: refreshedReply, reason: 'ambiguous' }];
const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { TelegramSettingsForm } from '/src/renderer/components/TelegramSettings.tsx';
import '/src/renderer/app.css';

// Keep the real form and replace the settings transport and clipboard bridge.
const fixture = window.fixture = {
    failures: ${JSON.stringify(initialFailures)}, reads: 0, copies: [], saves: 0, errors: [],
};
window.htp = {
    async copyText(text) { fixture.copies.push(text); },
};
const app = {
    api: {
        async telegramSettings() {
            fixture.reads++;
            return {
                enabled: true, senderIds: ['123'], workspacePath: '', scratchWorkspacePath: '/scratch',
                modeId: 'ask', status: 'polling', tokenConfigured: true, deliveryFailures: fixture.failures,
            };
        },
        async models() { return { modes: [{ id: 'ask', name: 'Ask' }] }; },
        async updateTelegramSettings() { fixture.saves++; },
    },
    toast() {},
    fail(error) { fixture.errors.push(String(error)); },
};
createRoot(document.getElementById('root')).render(React.createElement(TelegramSettingsForm, { app, workspaces: [] }));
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
                name: 'telegram-settings-fixture',
                resolveId(id) {
                    if (id === '/__fixture.js') return '\0telegram-settings-fixture.js';
                },
                load(id) {
                    if (id === '\0telegram-settings-fixture.js') return entry;
                },
                configureServer(server) {
                    server.middlewares.use((req, res, next) => {
                        if (req.url !== '/') return next();
                        res.setHeader('Content-Type', 'text/html');
                        res.end('<div id="root"></div><script type="module" src="/__fixture.js"></script>');
                    });
                },
            },
        ],
    });
    const window = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
    const evaluate = (code) => window.webContents.executeJavaScript(code);
    const wait = async (condition, label) => {
        const start = performance.now();

        while (!(await evaluate(condition))) {
            if (performance.now() - start > 10_000) throw new Error('Timed out waiting for ' + label);
            await delay(10);
        }
    };
    const section = `document.querySelector('[aria-label="Failed Telegram replies"]')`;
    const summaries = `[...${section}.querySelectorAll('summary')].map((item) => item.textContent.trim())`;
    const click = (label) =>
        evaluate(
            `[...${section}.querySelectorAll('button')].find((button) => button.textContent.trim() === ${JSON.stringify(label)}).click()`,
        );

    try {
        await server.listen();
        await window.loadURL(server.resolvedUrls.local[0]);
        await wait(`${section}?.querySelectorAll('summary').length === 2`, 'initial failed replies');
        assert.deepEqual(await evaluate(summaries), [
            'Delivery attempts exhausted · telegram:456',
            'Telegram rejected the reply · telegram:123',
        ]);

        await evaluate(`fixture.failures = ${JSON.stringify(refreshedFailures)}`);
        await click('Refresh');
        await wait(
            `${section}.querySelector('summary')?.textContent.includes('telegram:789')`,
            'refreshed failed reply',
        );
        assert.equal(await evaluate('fixture.reads'), 2);
        assert.deepEqual(await evaluate(summaries), ['Delivery could not be confirmed · telegram:789']);

        await evaluate(`${section}.querySelector('summary').click()`);
        assert.equal(await evaluate(`${section}.querySelector('pre').textContent`), refreshedReply);
        assert.equal(await evaluate(`${section}.querySelector('pre').childElementCount`), 0);
        await click('Copy reply');
        await wait('fixture.copies.length === 1', 'copy of the refreshed reply');
        assert.deepEqual(await evaluate('fixture.copies'), [refreshedReply]);
        assert.equal(await evaluate('fixture.saves'), 0);
        assert.deepEqual(await evaluate('fixture.errors'), []);
        console.log('Telegram settings: failed reply reasons, ordering, refresh, and copy passed.');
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
        rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        app.exit(process.exitCode ?? 0);
    });
