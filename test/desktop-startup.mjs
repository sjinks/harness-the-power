// Starts the app the way a user starts it who has no project: no folder on the command line, and the data folder in
// its default place. Checks that the legacy profile migrates on Linux, that models and modes are offered without a project,
// and that a chat and an automation work without one.
//
//   node test/desktop-startup.mjs     from the project folder, after `npm run build`
//   HTP_SMOKE_SHOTS=<folder>          also saves a screenshot of each picker
import { spawn } from 'node:child_process';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createClient } from '@libsql/client';
import { TABLE_SPANS, TABLE_THREADS } from '@mastra/core/storage';
import { LibSQLStore } from '@mastra/libsql';
import { MCP_SERVER_SOURCE } from './helpers/fixture.mjs';

const require = createRequire(import.meta.url);

function contrastRatio(background, foreground) {
    const luminance = (color) => {
        const [r, g, b] = color
            .match(/[\d.]+/g)
            .slice(0, 3)
            .map((channel) => {
                const value = Number(channel) / 255;

                return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
            });

        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const levels = [luminance(background), luminance(foreground)];

    return (Math.max(...levels) + 0.05) / (Math.min(...levels) + 0.05);
}

const projectRoot = process.cwd();
const sandbox = mkdtempSync(join(tmpdir(), 'htp-startup-'));
// Isolate the application profile and Copilot configuration from the user's installation.
const configHome = join(sandbox, 'config');
const copilotHome = join(sandbox, 'copilot-home');
mkdirSync(configHome);
mkdirSync(copilotHome);
mkdirSync(join(copilotHome, 'model-routers'));
writeFileSync(
    join(copilotHome, 'model-routers', 'htp-startup-fixture.model-router.yaml'),
    'version: 1\ndisplay-name: Startup Routing Fixture\nroutes:\n  - name: scripted-route\n    model: mock/scripted\n',
);
writeFileSync(
    join(copilotHome, 'model-routers', 'htp-startup-invalid.model-router.yaml'),
    'version: 2\ndisplay-name: Invalid Startup Router\nroutes:\n  - name: scripted-route\n    model: mock/scripted\n',
);
const mcpScript = join(sandbox, 'mcp-startup.cjs');
const readyMarker = (name) => join(sandbox, `${name}-ready`);
writeFileSync(
    mcpScript,
    `const timer = setInterval(() => {
    if (!require('node:fs').existsSync(process.argv[2])) return;
    clearInterval(timer);
    ${MCP_SERVER_SOURCE}
}, 20);`,
);
writeFileSync(
    join(copilotHome, 'mcp-config.json'),
    JSON.stringify({
        mcpServers: Object.fromEntries(
            ['first', 'second'].map((name) => [
                name,
                { type: 'stdio', command: 'node', args: [mcpScript, readyMarker(name)] },
            ]),
        ),
    }),
);
const legacyDataDir = join(configHome, 'Harness the Power');
const legacyInstructions = '# Keep the existing profile\n';

if (process.platform === 'linux') {
    mkdirSync(legacyDataDir);
    writeFileSync(join(legacyDataDir, 'AGENTS.md'), legacyInstructions);
}

const shots = process.env.HTP_SMOKE_SHOTS
    ? (mkdirSync(process.env.HTP_SMOKE_SHOTS, { recursive: true }), process.env.HTP_SMOKE_SHOTS)
    : undefined;
const environment = { ...process.env };
// The app must find its data folder by itself here.
delete environment.HTP_USER_DATA_DIR;
delete environment.HTP_DATA_DIR;

// A debugging port of this run's own. It guards nothing.
// eslint-disable-next-line sonarjs/pseudo-random
const debugPort = 9900 + Math.floor(Math.random() * 90);
const child = spawn(require('electron'), ['.', `--remote-debugging-port=${debugPort}`], {
    cwd: projectRoot,
    env: {
        ...environment,
        XDG_CONFIG_HOME: configHome,
        COPILOT_HOME: copilotHome,
        HTP_MOCK_MODEL: '1',
        HTP_TEST_PROVIDER_CATALOG: '1',
        MASTRA_OFFLINE: '1',
        OPENAI_API_KEY: 'fixture-only-for-model-catalog',
        OLLAMA_HOST: 'http://127.0.0.1:1',
        HTP_OFFSCREEN: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
});
let shellLog = '';
child.stdout.on('data', (chunk) => {
    shellLog += chunk;
});
child.stderr.on('data', (chunk) => {
    shellLog += chunk;
});
process.on('exit', () => {
    try {
        process.kill(-child.pid, 'SIGKILL');
    } catch {
        // The group is already gone.
    }

    rmSync(sandbox, { recursive: true, force: true });
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => process.exit(1));
}

/** What the test knows so far, for the report when something fails. */
const facts = { configHome };
/** Set once the window can be asked; the page text belongs in the report of a failure. */
let pageText = () => Promise.resolve('');
const finish = async (error) => {
    if (error) {
        console.error(error.message);
        console.error(`Facts: ${JSON.stringify(facts)}`);
        const page = await Promise.race([pageText().catch(() => ''), delay(1_000, '')]);

        if (page) {
            console.error(`--- page ---\n${page.slice(0, 1500)}`);
        }

        if (shellLog.trim()) {
            console.error(`--- shell log ---\n${shellLog.slice(-2000)}`);
        }

        const logFile = join(facts.dataDir ?? configHome, 'logs', 'runtime.log');

        if (existsSync(logFile)) {
            console.error(`--- runtime log ---\n${readFileSync(logFile, 'utf8').slice(-3000)}`);
        }
    }

    child.kill('SIGTERM');
    console.log(error ? 'DESKTOP STARTUP FAILED' : 'DESKTOP STARTUP PASSED');
    process.exit(error ? 1 : 0);
};

try {
    let target;

    for (let attempt = 0; attempt < 150 && !target; attempt += 1) {
        await delay(200);

        try {
            target = (await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json()).find(
                (candidate) => candidate.type === 'page' && !candidate.url.startsWith('devtools'),
            );
        } catch {
            // The debugging port opens with the window.
        }
    }

    if (!target) {
        throw new Error('The app opened no window.');
    }

    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => ((socket.onopen = resolve), (socket.onerror = reject)));
    let nextId = 0;
    const waiting = new Map();
    const workspaceLoads = [];
    const messagePosts = [];

    socket.onmessage = (event) => {
        const message = JSON.parse(event.data);

        if (message.id && waiting.has(message.id)) {
            waiting.get(message.id)(message);
            waiting.delete(message.id);
        }

        if (message.method === 'Network.responseReceived') {
            const { status, url } = message.params.response;
            const request = new URL(url);

            if (['/htp/models', '/htp/customizations'].includes(request.pathname)) {
                workspaceLoads.push({
                    route: request.pathname,
                    workspace: request.searchParams.get('workspace'),
                    status,
                });
            }
        }

        if (message.method === 'Network.requestWillBeSent') {
            const { url, method } = message.params.request;
            const { pathname } = new URL(url);

            if (method === 'POST' && /^\/htp\/sessions\/[^/]+\/messages$/.test(pathname)) {
                messagePosts.push(pathname);
            }
        }
    };

    const command = (method, params = {}) =>
        new Promise((resolve) => {
            const id = ++nextId;
            waiting.set(id, resolve);
            socket.send(JSON.stringify({ id, method, params }));
        });

    // The offscreen window never receives native focus; editor menus still need focused-page semantics.
    await command('Emulation.setFocusEmulationEnabled', { enabled: true });

    const evaluate = async (expression) => {
        const message = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });

        if (message.result?.exceptionDetails) {
            throw new Error(
                message.result.exceptionDetails.exception?.description ?? message.result.exceptionDetails.text,
            );
        }

        return message.result?.result?.value;
    };
    const text = async () => ((await evaluate('document.body?.innerText')) ?? '').toLowerCase();
    pageText = text;

    const shot = async (name) => {
        if (!shots) {
            return;
        }

        const { result } = await command('Page.captureScreenshot', { format: 'png' });
        writeFileSync(join(shots, `${name}.png`), Buffer.from(result.data, 'base64'));
    };
    const waitFor = async (label, probe, timeout = 15000) => {
        const deadline = performance.now() + timeout;

        while (performance.now() < deadline) {
            const value = await probe();

            if (value) {
                return value;
            }

            await delay(150);
        }

        throw new Error(`Timed out waiting for: ${label}`);
    };
    // Delay the renderer's fetch before it reaches the network. Restoring fetch releases held requests
    // without attaching or detaching DevTools interception from an in-flight response.
    const holdRequests = async (pathnamePattern) => {
        await evaluate(`(() => {
            const pattern = new RegExp(${JSON.stringify(pathnamePattern.source)});
            const fetch = window.fetch;
            const gate = Promise.withResolvers();
            const held = window.htpStartupRequests = {
                requested: false,
                release() {
                    window.fetch = fetch;
                    delete window.htpStartupRequests;
                    gate.resolve();
                },
            };
            window.fetch = async (input, options) => {
                const url = new URL(input instanceof Request ? input.url : input, location.href);
                if (pattern.test(url.pathname)) {
                    held.requested = true;
                    await gate.promise;
                }
                return fetch.call(window, input, options);
            };
        })()`);

        return {
            wait: (label) => waitFor(label, () => evaluate('window.htpStartupRequests.requested')),
            release: () => evaluate('window.htpStartupRequests.release()'),
        };
    };
    const centerOf = (selector, label) =>
        evaluate(
            `(() => {
                const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((candidate) => ${label === undefined ? 'true' : `candidate.textContent.includes(${JSON.stringify(label)})`});
                if (!el) return null;
                if (el.matches('.htp-tabs__editors [role=tab]')) {
                    el.closest('.htp-tab').scrollIntoView({block:'nearest',inline:'nearest'});
                }
                const r = el.getBoundingClientRect();
                return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
            })()`,
        );
    const clickAt = async (x, y) => {
        await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await command('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
        await command('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    };
    const click = async (selector, label) => {
        const point = await waitFor(`${selector} ${label ?? ''}`.trim(), () => centerOf(selector, label));
        await clickAt(point.x, point.y);
        await delay(300);
    };
    const press = async (key, code, keyCode, modifiers = 0) => {
        for (const type of ['keyDown', 'keyUp']) {
            await command('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: keyCode, modifiers });
        }

        await delay(150);
    };
    const primaryModifier = process.platform === 'darwin' ? 4 : 2;
    const type = (value) => command('Input.insertText', { text: value });
    const menuRows = () =>
        evaluate(
            "[...document.querySelectorAll('.htp-menu--floating [role=menuitem]')].map((row) => row.innerText.split('\\n')[0])",
        );
    const closeMenu = async () => {
        await press('Escape', 'Escape', 27);
        await waitFor('the menu to close', () => evaluate("!document.querySelector('.htp-menu--floating')"));
    };

    await command('Runtime.enable');
    await command('Page.enable');
    await waitFor(
        'the welcome screen',
        async () => {
            const body = await text();

            return body.includes("what's the move") && body.includes('runtime online') && !body.includes('opening ')
                ? true
                : false;
        },
        60000,
    );
    await delay(800);
    console.log('✓ the app starts with no folder and shows the welcome screen');

    const initialTheme = await evaluate('document.documentElement.dataset.theme');
    if (initialTheme !== 'cyan') throw new Error(`Expected the default cyan theme, got ${initialTheme}.`);
    await evaluate("localStorage.setItem('htp.theme', 'amber'); location.reload()");
    await waitFor('the saved theme to restore before the app starts', async () => {
        try {
            return (await evaluate('document.documentElement.dataset.theme')) === 'amber';
        } catch {
            // Reload briefly leaves DevTools without a document execution context.
            return false;
        }
    });
    await waitFor('the welcome screen after restoring the saved theme', async () => {
        const body = await text();

        return body.includes("what's the move") && body.includes('runtime online');
    });
    console.log('✓ the saved interface theme is restored at startup');

    await evaluate("document.querySelector('.htp-composer__input').focus()");
    await type('/');

    for (const name of ['/compact', '/recap', '/copy', '/export']) {
        await waitFor(`${name} on the welcome screen`, () => centerOf('.htp-slash__label', name));
    }

    await type('recap');
    await press('Enter', 'Enter', 13);
    await waitFor('a conversation requirement on the welcome screen', () =>
        centerOf('.htp-toasts', 'Open a conversation first.'),
    );
    await evaluate("document.querySelector('.htp-composer__input').select()");
    await press('Backspace', 'Backspace', 8);
    console.log('✓ conversation slash commands are discoverable at startup');

    const expected = process.platform === 'linux' ? join(configHome, 'harness-the-power') : legacyDataDir;
    const connection = await evaluate('window.htp.bootstrap()');
    const readCustomizations = async () => {
        const response = await fetch(`${connection.serverUrl}/htp/customizations`, {
            headers: { Authorization: `Bearer ${connection.token}` },
        });

        return response.json();
    };
    const serverStatus = (view, name) => view.mcpServers.find((server) => server.name === name)?.status;
    const pending = await readCustomizations();

    if (serverStatus(pending, 'first') !== 'connecting' || serverStatus(pending, 'second') !== 'connecting') {
        throw new Error('Expected the app to be usable while both MCP servers were still connecting.');
    }

    writeFileSync(readyMarker('first'), '');
    await waitFor('the first MCP tool while the second server is still connecting', async () => {
        const view = await readCustomizations();

        return (
            serverStatus(view, 'second') === 'connecting' &&
            view.toolListing.ok &&
            view.toolListing.modes.some((mode) => mode.tools.some((tool) => tool.name === 'first_hello'))
        );
    });
    writeFileSync(readyMarker('second'), '');
    await waitFor(
        'the second MCP server to connect',
        async () => serverStatus(await readCustomizations(), 'second') === 'connected',
    );
    console.log('✓ MCP servers connect independently after the app becomes usable');

    const runtime = await (
        await fetch(`${connection.serverUrl}/htp/bootstrap`, {
            headers: { Authorization: `Bearer ${connection.token}` },
        })
    ).json();

    Object.assign(facts, { dataDir: runtime.dataDir, expected, folders: readdirSync(configHome) });

    if (connection.requestedPath) {
        throw new Error(`The app was asked to open a folder: ${connection.requestedPath}`);
    }

    if (runtime.dataDir !== expected || !existsSync(expected)) {
        throw new Error(`The app used the wrong data folder: ${JSON.stringify(facts)}`);
    }

    const headers = { Authorization: `Bearer ${connection.token}` };
    const created = await fetch(`${connection.serverUrl}/htp/sessions`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelId: 'mock/scripted' }),
    });

    if (!created.ok) {
        throw new Error(`Could not create the desktop telemetry deletion fixture (${created.status})`);
    }

    const { id: deletionThreadId } = await created.json();
    const primary = createClient({ url: pathToFileURL(join(runtime.dataDir, 'htp.db')).href });
    const telemetry = createClient({ url: pathToFileURL(join(runtime.dataDir, 'htp-telemetry.db')).href });

    try {
        const {
            rows: [thread],
        } = await primary.execute({
            sql: `SELECT resourceId FROM "${TABLE_THREADS}" WHERE id = ?`,
            args: [deletionThreadId],
        });
        const trace = 'a'.repeat(32);
        await telemetry.execute({
            sql: `INSERT INTO "${TABLE_SPANS}"
                      (traceId, spanId, threadId, resourceId, name, spanType, isEvent, startedAt, createdAt, updatedAt)
                  VALUES (?, ?, ?, ?, 'Desktop trace fixture', 'agent_run', 0, datetime('now'), datetime('now'), datetime('now'))`,
            args: [trace, 'b'.repeat(16), deletionThreadId, thread.resourceId],
        });
        const deleted = await fetch(`${connection.serverUrl}/htp/sessions/${deletionThreadId}`, {
            method: 'DELETE',
            headers,
        });

        if (!deleted.ok) {
            throw new Error(`Could not delete the desktop telemetry fixture (${deleted.status})`);
        }

        await waitFor('the Electron runtime cleanup worker to purge the deleted session trace', async () => {
            const { rows } = await telemetry.execute({
                sql: `SELECT spanId FROM "${TABLE_SPANS}" WHERE traceId = ?`,
                args: [trace],
            });

            return rows.length === 0;
        });
        console.log('✓ the Electron runtime worker purges telemetry after conversation deletion');
    } finally {
        telemetry.close();
        primary.close();
    }

    if (process.platform === 'linux') {
        if (existsSync(legacyDataDir) || readFileSync(join(expected, 'AGENTS.md'), 'utf8') !== legacyInstructions) {
            throw new Error(`The old profile was not moved intact: ${JSON.stringify(facts)}`);
        }

        console.log('✓ the Linux profile migrates to harness-the-power and preserves its contents');
    }

    const chatGpt = await evaluate("window.htp.chatGpt('status')");

    if (!Array.isArray(chatGpt?.accounts) || chatGpt.accounts.length !== 0 || chatGpt.signingIn !== false) {
        throw new Error('A fresh desktop profile should have no ChatGPT account and no active sign-in.');
    }

    console.log('✓ the renderer can read signed-out ChatGPT account status');

    /**
     * Opens a model picker, which has the keyboard in its search field from the start, narrows it to `needle`, and
     * with `choose` picks the model that is left. The scripted model is picked for the chat and the automation: a
     * checkout with provider keys of its own has other models by default, which the test must not use.
     */
    const searchModels = async (scope, needle, { choose = false } = {}) => {
        await click(`${scope} .htp-model-picker .cyber-dropdown__trigger`);
        const search = await waitFor('the search field of the model picker', () =>
            evaluate(
                "(() => { const input = document.querySelector('.htp-menu--floating input[type=search]'); return input ? { placeholder: input.placeholder, focused: document.activeElement === input } : null; })()",
            ),
        );

        await evaluate("document.querySelector('.htp-menu--floating input[type=search]').select()");
        await type(needle);
        await delay(400);
        const rows = await menuRows();
        facts.modelSearch = {
            needle,
            rows,
            input: await evaluate(
                "(() => { const input = document.querySelector('.htp-menu--floating input[type=search]'); return { value: input?.value, focused: document.activeElement === input }; })()",
            ),
        };

        if (choose) {
            if (typeof choose === 'string') {
                await waitFor(`the ${choose} model option`, () =>
                    evaluate(`(() => {
                        const row = [...document.querySelectorAll('.htp-menu--floating [role=menuitem]')]
                            .find((candidate) => candidate.innerText.split('\\n')[0] === ${JSON.stringify(choose)});
                        row?.click();
                        return Boolean(row);
                    })()`),
                );
            } else {
                await click('.htp-menu--floating [role=menuitem]');
            }

            await waitFor('the model picker to close after a choice', () =>
                evaluate("!document.querySelector('.htp-menu--floating')"),
            );
        }

        return { placeholder: search.placeholder, rows };
    };

    // Models and modes need no project: the model list is loaded as soon as the window is up.
    const welcome = await searchModels('.htp-composer', 'scripted', { choose: true });
    facts.welcomePicker = welcome;
    await shot('start-01-model-picker');

    // The scripted model brings two. A checkout with provider keys of its own brings more.
    if (Number(/(\d+)/.exec(welcome.placeholder)?.[1]) < 2 || welcome.rows.join() !== 'scripted') {
        throw new Error(`No models are offered without a project: ${JSON.stringify(welcome)}`);
    }

    console.log('✓ without a project the prompt box offers models');

    const reasoningPicker = '.htp-composer [title="Reasoning effort"]';
    const waitForReasoningPicker = () =>
        waitFor('the reasoning picker to become available', () =>
            evaluate(
                `(() => { const button = document.querySelector(${JSON.stringify(reasoningPicker)}); return button && !button.disabled; })()`,
            ),
        );

    await searchModels('.htp-composer', 'openai/gpt-5.1', { choose: 'gpt-5.1' });
    await waitForReasoningPicker();
    await click(reasoningPicker, 'Default');
    const efforts = await menuRows();

    if (efforts.join() !== 'Default,None,Low,Medium,High') {
        throw new Error(`The reasoning picker should show the levels GPT-5.1 accepts: ${JSON.stringify(efforts)}`);
    }

    await click('.htp-menu--floating [role=menuitem]', 'Low');
    await waitFor('the draft reasoning effort to update', () => centerOf(reasoningPicker, 'Low'));
    await searchModels('.htp-composer', 'scripted', { choose: true });

    if (await centerOf(reasoningPicker)) {
        throw new Error('The scripted model should not show a reasoning effort picker.');
    }

    console.log('✓ the reasoning picker shows the selected model’s supported levels');

    const invalidRouter = await searchModels('.htp-composer', 'Invalid Startup Router');

    if (invalidRouter.rows.length > 0) {
        throw new Error(`Invalid routers must not be selectable: ${JSON.stringify(invalidRouter.rows)}`);
    }

    await closeMenu();

    await click('.htp-composer .cyber-dropdown__trigger', 'Agent');
    const modes = await waitFor('the modes of the agent picker', async () => {
        const rows = await menuRows();

        return rows.length > 0 ? rows : null;
    });

    await shot('start-02-modes');
    await closeMenu();

    if (!['Agent', 'Ask', 'Plan'].every((mode) => modes.includes(mode))) {
        throw new Error(`The modes are not offered without a project: ${JSON.stringify(modes)}`);
    }

    console.log('✓ without a project the prompt box offers the modes');

    // Closing the last folder should load quick-chat data instead of requesting the closed workspace again.
    const closeFixture = join(sandbox, 'close-fixture');
    mkdirSync(closeFixture);
    await command('Network.enable');
    const open = await fetch(`${connection.serverUrl}/htp/workspaces/open`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: closeFixture }),
    });

    if (!open.ok) {
        throw new Error(`Could not open the workspace fixture (HTTP ${open.status}).`);
    }

    const trust = await fetch(`${connection.serverUrl}/htp/workspaces/trust`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${connection.token}` },
        body: JSON.stringify({ path: closeFixture, trusted: true }),
    });

    if (!trust.ok) {
        throw new Error(`Could not trust the workspace fixture (HTTP ${trust.status}).`);
    }

    await waitFor('the open workspace', () => centerOf('.htp-group [title="Workspace actions"]'));
    await click('.htp-composer .cyber-dropdown__trigger', 'No workspace');
    await click('.htp-menu--floating [role=menuitem]', 'close-fixture');
    const hasLoaded = (workspace) =>
        ['/htp/models', '/htp/customizations'].every((route) =>
            workspaceLoads.some((load) => load.route === route && load.workspace === workspace && load.status === 200),
        );

    await waitFor('workspace models and customizations', () => hasLoaded(closeFixture));
    workspaceLoads.length = 0;
    await click('.htp-group [title="Workspace actions"]');
    await click('.htp-menu--floating [role=menuitem]', 'Close workspace');
    await waitFor('the quick-chat workspace selector', () =>
        centerOf('.htp-composer [title="Quick chat without a workspace"]'),
    );
    await waitFor('quick-chat models and customizations after close', () => hasLoaded(null));
    const rejectedLoads = workspaceLoads.filter((load) => load.workspace === closeFixture && load.status === 404);

    if (rejectedLoads.length > 0) {
        throw new Error(`Closing the workspace sent stale requests: ${JSON.stringify(rejectedLoads)}`);
    }

    await command('Network.disable');
    console.log('✓ closing the last workspace reloads quick-chat models and customizations without stale requests');

    const workspaceMarker = readyMarker('recent-workspace');
    writeFileSync(
        join(closeFixture, '.mcp.json'),
        JSON.stringify({
            mcpServers: { slowWorkspace: { type: 'stdio', command: 'node', args: [mcpScript, workspaceMarker] } },
        }),
    );
    const bootstrapGate = await holdRequests(/^\/htp\/bootstrap$/);
    await click('.htp-composer .cyber-dropdown__trigger', 'No workspace');
    await click('.htp-menu--floating [role=menuitem]', 'close-fixture');
    await waitFor(
        'the recent workspace to open before its MCP server responds',
        () => centerOf('.htp-composer .cyber-dropdown__trigger', 'close-fixture'),
        5000,
    );
    await bootstrapGate.wait('the workspace list refresh to be held while the picker updates');
    await bootstrapGate.release();

    const workspaceCustomizations = async () => {
        const response = await fetch(
            `${connection.serverUrl}/htp/customizations?workspace=${encodeURIComponent(closeFixture)}`,
            {
                headers: { Authorization: `Bearer ${connection.token}` },
            },
        );

        return response.json();
    };

    await waitFor('the workspace MCP server to be connecting', async () =>
        (await workspaceCustomizations()).mcpServers?.some(
            (server) => server.name === 'slowWorkspace' && server.status === 'connecting',
        ),
    );
    writeFileSync(workspaceMarker, '');
    await waitFor('the workspace MCP server to finish connecting', async () =>
        (await workspaceCustomizations()).mcpServers?.some(
            (server) => server.name === 'slowWorkspace' && server.status === 'connected',
        ),
    );
    await click('.htp-group [title="Workspace actions"]');
    await click('.htp-menu--floating [role=menuitem]', 'Close workspace');
    await waitFor('quick chat after closing the recent workspace fixture', () =>
        centerOf('.htp-composer [title="Quick chat without a workspace"]'),
    );
    console.log('✓ selecting a recent workspace does not wait for its MCP server');

    // Hold the opening stream to exercise a slow connection to a new chat.
    await command('Network.enable');
    facts.openingMessagePosts = messagePosts;
    const streamGate = await holdRequests(/\/agent-controller\/[^/]+\/sessions\/[^/]+\/stream$/);
    await evaluate("document.querySelector('.htp-composer__input').focus()");
    await type('hello without a project');
    await press('Enter', 'Enter', 13);
    await streamGate.wait('the new chat to request its event stream');
    await waitFor('the first prompt to appear while the event stream is still connecting', () =>
        centerOf('.htp-transcript .htp-msg--user .htp-msg__bubble', 'hello without a project'),
    );

    if (await evaluate("Boolean(document.querySelector('.htp-transcript__state'))")) {
        throw new Error('The opening spinner stayed visible after the initial snapshot loaded');
    }

    if (messagePosts.length !== 0) {
        throw new Error('The opening prompt was sent before the chat stream connected');
    }

    await streamGate.release();
    await waitFor('the reply', async () => (await text()).includes('you said: hello without a project'));

    if (messagePosts.length !== 1) {
        throw new Error(`Expected exactly one send for the opening prompt, got ${messagePosts.length}`);
    }

    await command('Network.disable');
    console.log('✓ the first prompt appears while connecting, sends once, and gets a reply');

    const liveQuestion = 'Can you keep my question visible? [mock:slow]';
    await waitFor('the first reply to finish', () => centerOf('.htp-composer .htp-send', 'Send'));
    await waitFor('the main agent token breakdown to remain visible after completion', () =>
        centerOf(
            '.htp-working .htp-text-muted',
            'Main agent tokens · 12 input · 20 output · 0 cached input · 32 total',
        ),
    );
    await waitFor('the first question to appear in the transcript', () =>
        centerOf('.htp-transcript .htp-msg--user .htp-msg__bubble', 'hello without a project'),
    );
    await evaluate("document.querySelector('.htp-composer__input').focus()");
    await type(liveQuestion);
    await press('Enter', 'Enter', 13);
    await waitFor('the second reply to start streaming', async () =>
        (await text()).includes('still working, line 01 of 60'),
    );
    const questions = await evaluate(
        "[...document.querySelectorAll('.htp-transcript .htp-msg--user .htp-msg__bubble')].map((bubble) => bubble.innerText.trim())",
    );

    if (questions.join('\n') !== `hello without a project\n${liveQuestion}`) {
        throw new Error(
            `The user questions should appear once each while the model is streaming: ${JSON.stringify(questions)}`,
        );
    }

    const liveTimesVisible = await evaluate(`(() => {
        const transcript = document.querySelector('.htp-transcript');
        const question = [...transcript.querySelectorAll('.htp-msg--user')].at(-1);
        const reply = [...transcript.querySelectorAll('.htp-msg--assistant')].find((row) =>
            row.textContent.toLowerCase().includes('still working, line 01 of 60'));
        return [question, reply].every((row) => {
            const time = row?.querySelector('time');
            return time?.checkVisibility() && time.textContent.trim() && Number.isFinite(Date.parse(time.dateTime));
        });
    })()`);

    if (!liveTimesVisible) {
        throw new Error('Expected visible timestamps on the latest question and streaming reply');
    }

    console.log('✓ both questions stay visible exactly once while the second reply streams');

    const submitDuringRun = async (prompt, modifiers = 0) => {
        await evaluate("document.querySelector('.htp-composer__input').focus()");
        await type(prompt);
        // Stop can appear before the previous send is acknowledged. Steer becomes enabled once Enter can submit.
        await waitFor(`the active composer to accept ${prompt}`, () =>
            centerOf('.htp-composer .htp-send:enabled', 'Steer'),
        );
        await press('Enter', 'Enter', 13, modifiers);
    };

    await submitDuringRun('Desktop queued follow-up');
    await waitFor('Enter to show a queued follow-up', () => centerOf('.htp-queued__item', 'Desktop queued follow-up'));
    await submitDuringRun('Desktop steering direction', primaryModifier);
    await waitFor('the steering reply to replace the slow run', async () =>
        (await text()).includes('you said: desktop steering direction'),
    );
    await waitFor('the queued follow-up to run after steering', async () =>
        (await text()).includes('you said: desktop queued follow-up'),
    );

    if ((await text()).includes('done working slowly')) {
        throw new Error('The original turn ran to completion after steering.');
    }

    await waitFor('the steered turn to finish', () => centerOf('.htp-composer .htp-send', 'Send'));
    const delivered = await evaluate(
        "[...document.querySelectorAll('.htp-transcript .htp-msg--user .htp-msg__bubble')].map((bubble) => bubble.innerText.trim()).filter((message) => message.startsWith('Desktop '))",
    );

    if (delivered.join('\n') !== 'Desktop steering direction\nDesktop queued follow-up') {
        throw new Error(`Expected each message once in delivery order: ${JSON.stringify(delivered)}`);
    }

    console.log('✓ steering interrupts the active turn and preserves the queued follow-up');

    const stoppedPrompt = 'Stop the original run [mock:slow]';
    const queuedPrompt = 'Run this after stopping [mock:slow]';
    const nextPrompt = 'Keep this queued until the next turn';
    await evaluate("document.querySelector('.htp-composer__input').focus()");
    await type(stoppedPrompt);
    await waitFor('the idle composer to accept the original prompt', () =>
        centerOf('.htp-composer .htp-send:enabled', 'Send'),
    );
    await press('Enter', 'Enter', 13);
    await submitDuringRun(queuedPrompt);
    await waitFor('the follow-up to be queued before stopping', () => centerOf('.htp-queued__item', queuedPrompt));
    await submitDuringRun(nextPrompt);
    await waitFor('both follow-ups to be queued', () => centerOf('.htp-queued__item', nextPrompt));
    await click('.htp-composer button', 'Stop');
    await waitFor('the queued message to reach the transcript', () => centerOf('.htp-msg--user', queuedPrompt));
    await waitFor('the follow-up to be running', () => centerOf('.htp-composer button', 'Stop'));

    if (await centerOf('.htp-queued__item', queuedPrompt)) {
        throw new Error('Delivered follow-up is still shown in the queue after stopping the preceding run');
    }

    if (!(await centerOf('.htp-queued__item', nextPrompt))) {
        throw new Error('The next follow-up left the queue before it was delivered');
    }

    await click('.htp-composer button', 'Stop');
    await waitFor('the second follow-up to answer', async () =>
        (await text()).includes('you said: keep this queued until the next turn'),
    );
    await waitFor('the follow-up run to finish', () => centerOf('.htp-composer .htp-send', 'Send'));
    await waitFor('the queue to empty', async () => !(await centerOf('.htp-queued__item', nextPrompt)));
    console.log('✓ a follow-up leaves the queue when it starts after Stop');

    await evaluate("document.querySelector('.htp-composer__input').focus()");
    await type('/');

    for (const command of ['/compact', '/recap', '/copy', '/export']) {
        await waitFor(command + ' in the command menu', () => centerOf('.htp-slash__label', command));
    }

    await type('copy');
    await press('Enter', 'Enter', 13);
    await waitFor('copy confirmation', () => centerOf('.htp-toasts', 'Copied to clipboard'));
    await type('/export');
    await press('Enter', 'Enter', 13);
    await waitFor('export options', () => centerOf('.htp-dialog__title', 'Export conversation'));
    await waitFor('persistent slash command feedback', () =>
        centerOf('.htp-composer__hint', 'Preparing conversation export…'),
    );
    await click('.htp-dialog button', 'Continue');
    await waitFor('export confirmation', () => centerOf('.htp-toasts', 'Conversation copied to clipboard'));
    console.log('✓ conversation slash commands appear and show progress and clipboard confirmations');

    const setTracing = async (enabled) => {
        const response = await fetch(`${connection.serverUrl}/htp/settings`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ conversationTracing: enabled }),
        });

        if (!response.ok) {
            throw new Error(`Could not update conversation tracing (HTTP ${response.status}).`);
        }
    };

    await setTracing(true);
    const multiline = 'First JSON Lines fixture line\nSecond JSON Lines fixture line';
    await click('.htp-composer__input');
    await type(multiline);
    await press('Enter', 'Enter', 13);
    await waitFor('the multiline message to get a reply', async () =>
        (await text()).includes('you said: first json lines fixture line'),
    );
    await waitFor('the multiline turn to finish', () => centerOf('.htp-composer .htp-send', 'Send'));
    await type('/export jsonl');
    await press('Enter', 'Enter', 13);
    await waitFor('JSON Lines export options', () =>
        centerOf('.htp-dialog__title', 'Export conversation as JSON Lines'),
    );
    await click('.htp-dialog button', 'Continue');
    await click('.htp-composer__input');
    await press('v', 'KeyV', 86, primaryModifier);
    const jsonl = await waitFor('the pasted JSON Lines transcript', () =>
        evaluate("document.querySelector('.htp-composer__input').value"),
    );
    const records = jsonl
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line));
    const firstUser = records.find(({ role }) => role === 'user');
    const lastUser = records.findLast(({ role }) => role === 'user');

    if (firstUser?.content !== 'hello without a project' || lastUser?.content !== multiline) {
        throw new Error('The JSON Lines export must preserve message order and embedded newlines.');
    }

    if (records[0].role !== 'system' || !records[0].content.includes('## Working on a task')) {
        throw new Error('The JSON Lines export must start with the recorded system prompt.');
    }

    if (
        !records.some(({ role }) => role === 'assistant') ||
        !records.every(({ createdAt }) => Number.isFinite(Date.parse(createdAt)))
    ) {
        throw new Error('Expected JSON Lines transcript records with assistant messages and timestamps.');
    }

    await press('a', 'KeyA', 65, primaryModifier);
    await press('Backspace', 'Backspace', 8);
    await setTracing(false);
    console.log('✓ /export jsonl includes recorded system messages and one record per text message');

    await searchModels('.htp-composer', 'openai/gpt-5.1', { choose: 'gpt-5.1' });
    await waitForReasoningPicker();
    await click(reasoningPicker, 'Default');
    await click('.htp-menu--floating [role=menuitem]', 'Medium');
    await waitFor('the live reasoning effort to update', () => centerOf(reasoningPicker, 'Medium'));
    await waitForReasoningPicker();
    await click(reasoningPicker, 'Medium');
    await click('.htp-menu--floating [role=menuitem]', 'Default');
    await waitFor('the live reasoning effort to reset', () => centerOf(reasoningPicker, 'Default'));
    await searchModels('.htp-composer', 'scripted', { choose: true });
    await waitFor(
        'the reasoning picker to hide after switching models',
        async () => !(await centerOf(reasoningPicker)),
    );
    console.log('✓ a live chat can set and reset reasoning effort');

    // A single-route router must not need a classifier or make a provider request. Exercise the real chat picker,
    // execution, and historical badge; the scripted model is the same deterministic test provider used above.
    await searchModels('.htp-composer', 'Startup Routing Fixture', { choose: 'Startup Routing Fixture' });
    await waitFor('the selected router to appear in the live model picker', () =>
        centerOf('.htp-composer .htp-model-picker .cyber-dropdown__trigger', 'Startup Routing Fixture'),
    );
    await waitFor('router-controlled effort before the first routed request', () =>
        centerOf('.htp-composer span.htp-chip', 'Reasoning · By router'),
    );

    if (await centerOf(reasoningPicker)) {
        throw new Error('Router-controlled reasoning must not be editable.');
    }

    const routedPrompt = 'confirm the startup routing fixture';
    const routedReplyHasBadge = () =>
        evaluate(`Array.from(document.querySelectorAll('.htp-msg--assistant')).some((reply) =>
        reply.innerText.toLowerCase().includes(${JSON.stringify(`you said: ${routedPrompt}`)}) &&
        reply.querySelector('.htp-msg__meta')?.innerText.includes('Startup Routing Fixture · scripted-route · mock/scripted · Reasoning: Default'))`);

    await click('.htp-composer__input');
    await type(routedPrompt);
    await press('Enter', 'Enter', 13);
    await waitFor('the completed routed response with its chosen route and effective model', routedReplyHasBadge);
    await waitFor('read-only provider-default reasoning on a resolved router', () =>
        centerOf('.htp-composer span.htp-chip', 'Reasoning · Default'),
    );
    await waitFor('the routed turn to finish', () => centerOf('.htp-composer .htp-send', 'Send'));
    await searchModels('.htp-composer', 'openai/gpt-5.1', { choose: 'gpt-5.1' });
    await waitFor('a concrete model to restore the editable reasoning picker', () =>
        centerOf(reasoningPicker, 'Default'),
    );

    if (!(await routedReplyHasBadge())) {
        throw new Error('A manual model change erased the earlier routed response badge.');
    }

    await searchModels('.htp-composer', 'scripted', { choose: true });
    console.log(
        '✓ a chat router resolves, displays its historical decision and restores ordinary model controls on manual selection',
    );

    const chatTitle = await evaluate("document.querySelector('.htp-session--active .htp-session__title').textContent");
    const sessionList = await fetch(`${connection.serverUrl}/htp/sessions`, {
        headers: { Authorization: `Bearer ${connection.token}` },
    });
    const { id: longThreadId } = (await sessionList.json()).find((session) => session.title === chatTitle);
    // Seed the isolated desktop profile so the next turn falls outside the renderer's former 100-message window.
    const store = new LibSQLStore({ id: 'long-history-fixture', url: `file:${join(runtime.dataDir, 'htp.db')}` });

    try {
        const memory = await store.getStore('memory');
        const thread = await memory.getThreadById({ threadId: longThreadId });
        await memory.saveMessages({
            messages: Array.from({ length: 100 }, (_, i) => {
                const role = i % 2 === 0 ? 'user' : 'assistant';

                return {
                    id: `long-history-${i}`,
                    threadId: longThreadId,
                    resourceId: thread.resourceId,
                    role,
                    createdAt: new Date(Date.UTC(2025, 0, 1, 0, 0, i)),
                    content: { format: 2, parts: [{ type: 'text', text: `Earlier ${role} message ${i + 1}` }] },
                };
            }),
        });
    } finally {
        await store.close();
    }

    const followUp = 'follow-up after a hundred messages';
    const historyIncludesTurn = () =>
        evaluate(`(() => {
            const transcript = document.querySelector('.htp-transcript');
            if (!transcript) return false;
            const questions = [...transcript.querySelectorAll('.htp-msg--user .htp-msg__bubble')].map((message) => message.textContent.trim());
            const replies = [...transcript.querySelectorAll('.htp-msg--assistant')].map((message) => message.textContent.toLowerCase());
            return questions[0] === 'Earlier user message 1'
                && questions.filter((question) => question === ${JSON.stringify(followUp)}).length === 1
                && replies.filter((reply) => reply.includes(${JSON.stringify(`you said: ${followUp}`)})).length === 1;
        })()`);

    await evaluate("document.querySelector('.htp-composer__input').focus()");
    await type(followUp);
    await press('Enter', 'Enter', 13);
    await waitFor('the full history plus the completed follow-up turn', historyIncludesTurn);
    const scrollToTop = () => evaluate("document.querySelector('.htp-transcript').scrollTop = 0");
    const atTranscriptEnd = async () => {
        const scroll = await evaluate(`(() => {
            const transcript = document.querySelector('.htp-transcript');
            return {
                top: transcript.scrollTop,
                height: transcript.clientHeight,
                content: transcript.scrollHeight,
                following: transcript.dataset.followingLatest,
            };
        })()`);

        facts.transcriptScroll = scroll;

        return scroll.content > scroll.height && Math.abs(scroll.top + scroll.height - scroll.content) <= 1;
    };
    const transcriptTop = () => evaluate("document.querySelector('.htp-transcript').scrollTop");
    await scrollToTop();
    await click('.htp-new-session', 'New session');
    await click('.htp-session', chatTitle);
    await waitFor('the full history plus the saved follow-up turn after reopening', historyIncludesTurn);
    await waitFor(
        'the saved routed response to retain its original historical badge on reopening',
        routedReplyHasBadge,
    );
    await waitFor('the reopened transcript to show its end', atTranscriptEnd);
    console.log('✓ a chat with over 100 messages keeps its old history and its new turn after reopening');
    const savedTimes = await evaluate(`['.htp-msg--user', '.htp-msg--assistant'].map((role) =>
        document.querySelector('.htp-transcript ' + role + ' time')?.dateTime
    )`);

    if (savedTimes.join() !== '2025-01-01T00:00:00.000Z,2025-01-01T00:00:01.000Z') {
        throw new Error(`Expected the original timestamps on stored messages: ${JSON.stringify(savedTimes)}`);
    }

    console.log('✓ live and stored messages show their creation timestamps');

    await evaluate("document.querySelector('.htp-composer__input').focus()");
    await type('Check the scroll position [mock:slow]');
    await press('Enter', 'Enter', 13);
    const waitForSlowLine = (line) =>
        waitFor(`streamed line ${line}`, () =>
            evaluate(`Array.from(document.querySelectorAll('.htp-transcript .htp-msg--assistant')).at(-1)
                ?.textContent.toLowerCase().includes('still working, line ${line} of 60')`),
        );

    await waitForSlowLine('01');
    await scrollToTop();
    await waitForSlowLine('12');

    if ((await transcriptTop()) > 1) {
        throw new Error('Streaming moved the transcript while the reader was at the top.');
    }

    // Grow the content in the same browser task as the scroll, before its scroll event can fire.
    await evaluate(`(() => {
        const transcript = document.querySelector('.htp-transcript');
        transcript.scrollTop = transcript.scrollHeight;
        transcript.querySelector('.htp-transcript__inner').style.paddingBottom = '200px';
    })()`);
    await waitFor('follow mode to resume after the transcript grows before the scroll event', atTranscriptEnd);
    await evaluate("document.querySelector('.htp-transcript__inner').style.removeProperty('padding-bottom')");
    await waitForSlowLine('30');
    await waitFor('the transcript to follow the stream after scrolling back down', atTranscriptEnd);
    await click('.htp-composer .htp-send', 'Stop');
    await waitFor('the scroll test turn to stop', () => centerOf('.htp-composer .htp-send', 'Send'));
    console.log('✓ reopening scrolls to the end and live output follows only when the reader is at the end');

    const stopChatTitle = 'Stop control on the opening turn';
    await click('.htp-new-session', 'New session');
    await evaluate("document.querySelector('.htp-composer__input').focus()");
    await type(`${stopChatTitle} [mock:slow]`);
    await press('Enter', 'Enter', 13);
    await waitFor('Stop on the first turn of a new chat', () => centerOf('.htp-composer .htp-send', 'Stop'));
    await click('.htp-session', chatTitle);
    await waitFor('the other chat to be visible', historyIncludesTurn);
    await click('.htp-session', stopChatTitle);
    await waitFor('Stop when reopening the active first turn', () => centerOf('.htp-composer .htp-send', 'Stop'), 5000);
    await click('.htp-composer .htp-send', 'Stop');
    await waitFor('Send to return after stopping the first turn', () => centerOf('.htp-composer .htp-send', 'Send'));
    console.log('✓ the first turn shows Stop even after switching away and back');

    // The form of a new automation offers the same models, and the automation runs without a project.
    await click('.htp-destination', 'Automations');
    await click('.htp-automations .cyber-btn', 'New automation');
    await waitFor('the new automation form', () => evaluate("!!document.querySelector('.htp-automations__form')"));
    const formPicker = await searchModels('.htp-automations__form', 'scripted', { choose: true });
    facts.formPicker = formPicker;
    await shot('start-03-automation-model-picker');

    if (formPicker.rows.join() !== 'scripted') {
        throw new Error(`The new automation form offers no model without a project: ${JSON.stringify(formPicker)}`);
    }

    console.log('✓ the form of a new automation offers models without a project');
    await evaluate("document.querySelector('.htp-automations__form input').focus()");
    await type('Without a project');
    await evaluate("document.querySelector('.htp-automations__form textarea').focus()");
    await type('hello from the automation');
    await click('.htp-automations__form button[type=submit]');
    await waitFor('the automation to be listed', () =>
        evaluate("document.querySelectorAll('.htp-automations__item').length > 0"),
    );
    await click('.htp-automations__item .cyber-btn', 'Run now');
    await waitFor('the automation to acknowledge its manual run', () =>
        evaluate(
            "document.querySelector('.htp-automations__item .htp-automations__meta')?.innerText.includes('Last run')",
        ),
    );
    await click('.htp-automations__item .cyber-btn', 'Open session');
    await waitFor(
        'the reply of the automation',
        async () => {
            const body = await text();

            return body.includes('you said: hello from the automation') && !body.includes('agent is working');
        },
        30000,
    );
    console.log('✓ an automation created without a project runs and its reply is shown');

    const unauthorized = createServer((_request, response) => {
        response.writeHead(401, { 'Content-Type': 'text/plain' });
        response.end('Unauthorized');
    });

    await new Promise((resolve) => unauthorized.listen(0, '127.0.0.1', resolve));
    unauthorized.unref();

    try {
        await click('.htp-destination', 'Customizations');
        await click('.htp-sections [role=tab]', 'Model Routers');
        await click('.htp-router-link', 'Startup Routing Fixture');
        await waitFor('the model router editor to show its concrete route and model', () =>
            evaluate(
                `document.querySelector('[name="route-0-name"]')?.value === 'scripted-route' &&
                 document.querySelector('[name="route-0-models"]')?.value === 'mock/scripted'`,
            ),
        );
        await evaluate(`Array.from(document.querySelectorAll('.htp-router-editor button'))
            .find((button) => button.textContent.trim() === 'Cancel').scrollIntoView({ block: 'center' })`);
        await click('.htp-router-editor button', 'Cancel');
        await waitFor('the router editor to close after cancelling', () =>
            evaluate("document.querySelector('.htp-router-editor') === null"),
        );
        await waitFor('the unsupported router version to be reported beside its source file', () =>
            evaluate(
                "Array.from(document.querySelectorAll('.htp-view__body tr')).some((row) => row.textContent.includes('htp-startup-invalid.model-router.yaml') && row.textContent.includes('version'))",
            ),
        );
        console.log('✓ invalid model routers are diagnosed without being offered for selection');
        await click('.htp-sections [role=tab]', 'MCP servers');
        writeFileSync(
            join(runtime.dataDir, 'mcp-config.json'),
            JSON.stringify({
                mcpServers: {
                    privateFixture: { type: 'http', url: `http://127.0.0.1:${unauthorized.address().port}/mcp` },
                },
            }),
        );
        await waitFor('the externally saved MCP server and its authentication status', () =>
            centerOf('.htp-view__body tr', 'Sign-in required'),
        );
        await waitFor('the browser sign-in action', () => centerOf('.htp-view__body tr button', 'Sign in'));
        const signInPoint = await centerOf('.htp-view__body tr button', 'Sign in');
        await command('Input.dispatchMouseEvent', { type: 'mouseMoved', ...signInPoint });
        const styling = await waitFor('the hovered MCP sign-in button', () =>
            evaluate(`(async () => {
                const button = [...document.querySelectorAll('.htp-table button:hover')].find((item) => item.textContent.includes('Sign in'));
                if (!button) return null;
                const swatch = document.createElement('span');
                swatch.style.color = 'var(--btn-color)';
                button.append(swatch);
                const fill = getComputedStyle(swatch).color;
                swatch.remove();
                const transitions = button.getAnimations({ subtree: true }).filter((animation) => animation instanceof CSSTransition);
                await Promise.allSettled(transitions.map((transition) => transition.finished));
                return {
                    fill,
                    text: getComputedStyle(button).color,
                    centered: [...button.closest('table').querySelectorAll('th, td')]
                        .every((cell) => getComputedStyle(cell).verticalAlign === 'middle'),
                };
            })()`),
        );
        const hoverContrast = contrastRatio(styling.fill, styling.text);

        if (!styling.centered || !Number.isFinite(hoverContrast) || hoverContrast < 4.5) {
            throw new Error(`Unexpected MCP table styling: ${JSON.stringify(styling)}`);
        }

        console.log('✓ MCP table cells are centered and the hovered sign-in label has readable contrast');
        await click('.htp-view__body tr button', 'Stop');
        await waitFor('the stopped MCP server', () => centerOf('.htp-view__body tr', 'Stopped'));
        await click('.htp-view__body tr button', 'Start');
        await waitFor('MCP sign-in is available again', () => centerOf('.htp-view__body tr button', 'Sign in'));
        console.log('✓ The open MCP tab reloads saved config and offers sign-in, Stop, and Start');
    } finally {
        unauthorized.close();
    }

    await click('.htp-view .cyber-dropdown__trigger', 'New');
    await click('.htp-menu--floating [role=menuitem]', 'Custom agent');
    await waitFor('the new custom agent name field', () => centerOf('.htp-dialog input'));
    await type('save-shortcut');
    await press('Enter', 'Enter', 13);
    const agentFile = join(runtime.dataDir, 'agents', 'save-shortcut.agent.md');
    await waitFor('the new agent file', () => existsSync(agentFile));
    // Monaco can expose text before its containing pane settles. Require a stable, visible
    // text point across painted frames rather than sending a stale coordinate to the sidebar.
    const menuPoint = await waitFor('the agent description in the visible editor to receive the pointer', () =>
        evaluate(`(async () => {
            const pointOf = (token) => {
                if (!token.isConnected) return null;
                const rect = token.getBoundingClientRect();
                const pane = token.closest('.htp-main__pane').getBoundingClientRect();
                if (rect.width <= 0 || rect.height <= 0) return null;
                const point = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
                if (point.x < pane.left || point.x > pane.right || point.y < pane.top || point.y > pane.bottom) return null;
                return document.elementFromPoint(point.x, point.y)?.closest('.view-line') === token.closest('.view-line') ? point : null;
            };
            const tokens = document.querySelectorAll('.htp-main__pane:not([hidden]) .htp-file .monaco-editor .view-line span span');
            for (const token of tokens) {
                if (!token.textContent.includes('Describe')) continue;
                const before = pointOf(token);
                if (!before) continue;
                await new Promise(requestAnimationFrame);
                await new Promise(requestAnimationFrame);
                const after = pointOf(token);
                if (after && Math.abs(after.x - before.x) < 0.5 && Math.abs(after.y - before.y) < 0.5) return after;
                return null;
            }
            return null;
        })()`),
    );

    await evaluate(`(() => {
        window.__monacoMenuEvents = [];
        window.__monacoMenuAbort = new AbortController();
        for (const type of ['mousedown', 'mouseup', 'contextmenu', 'focus', 'blur']) {
            document.addEventListener(type, (event) => queueMicrotask(() => window.__monacoMenuEvents.push({
                type, target: event.target.className, button: event.button, buttons: event.buttons, x: event.clientX, y: event.clientY,
                prevented: event.defaultPrevented, focused: document.hasFocus(),
            })), { capture: true, signal: window.__monacoMenuAbort.signal });
        }
    })()`);
    await command('Input.dispatchMouseEvent', { ...menuPoint, type: 'mouseMoved' });

    for (const type of ['mousePressed', 'mouseReleased']) {
        await command('Input.dispatchMouseEvent', { ...menuPoint, type, button: 'right', clickCount: 1 });
    }

    const menuColors = await waitFor('the Monaco context menu', () =>
        evaluate(`(() => {
            const roots = [document, ...[...document.querySelectorAll('.shadow-root-host')].map((host) => host.shadowRoot)];
            const row = roots.flatMap((root) => [...(root?.querySelectorAll('.monaco-menu-container [role=menuitem]') ?? [])])
                .find((item) => item.textContent.includes('Command Palette') && item.getBoundingClientRect().width > 0);
            const surface = row?.closest('.monaco-scrollable-element');
            if (!surface) return null;
            return { background: getComputedStyle(surface).backgroundColor, text: getComputedStyle(row).color };
        })()`),
    ).catch(async (error) => {
        await shot('editor-context-menu-failure');
        const diagnostic = await evaluate(`(() => {
            const roots = [document];
            for (let index = 0; index < roots.length; index += 1) {
                for (const element of roots[index].querySelectorAll('*')) {
                    if (element.shadowRoot) roots.push(element.shadowRoot);
                }
            }
            return {
                events: window.__monacoMenuEvents,
                focused: document.activeElement?.outerHTML.slice(0, 500),
                menus: roots.flatMap((root) => [...root.querySelectorAll('[role^="menuitem"]')].map((item) => ({
                    text: item.textContent,
                    className: item.className,
                    width: item.getBoundingClientRect().width,
                }))).slice(0, 30),
            };
        })()`);

        console.error('Monaco context menu diagnostic:', JSON.stringify({ point: menuPoint, ...diagnostic }));

        throw error;
    });

    await evaluate('window.__monacoMenuAbort.abort()');
    const alpha = Number(menuColors.background.match(/[\d.]+/g)[3] ?? 1);
    const contrast = contrastRatio(menuColors.background, menuColors.text);

    if (alpha !== 1 || !Number.isFinite(contrast) || contrast < 4.5) {
        throw new Error(`Unexpected Monaco context menu colors: ${JSON.stringify(menuColors)}`);
    }

    await shot('editor-context-menu');
    await press('Escape', 'Escape', 27);
    console.log('✓ Monaco context menu has an opaque background and light text');
    const template = readFileSync(agentFile, 'utf8');
    const edit = `Keep replies concise. ${'long editor line '.repeat(100).trim()}`;
    await click('.htp-file .monaco-editor .view-lines', 'Describe');
    await press('End', 'End', 35, primaryModifier);
    await type(edit);
    await waitFor('the edited agent to be marked unsaved', () => centerOf('.htp-file__dirty'));

    if (readFileSync(agentFile, 'utf8') !== template) {
        throw new Error('The agent file changed before pressing the save shortcut.');
    }

    await press('s', 'KeyS', 83, primaryModifier);
    await waitFor(
        'the new agent edit to reach disk after the save shortcut',
        () => readFileSync(agentFile, 'utf8') === template + edit,
    );
    const visibleLines = () =>
        evaluate("document.querySelectorAll('.htp-file .monaco-editor .view-lines .view-line').length");
    const unwrapped = await visibleLines();
    await press('z', 'KeyZ', 90, 1);
    await waitFor('Alt+Z to wrap the long editor line', async () => (await visibleLines()) > unwrapped);
    await press('z', 'KeyZ', 90, 1);
    await waitFor('Alt+Z to unwrap the long editor line', async () => (await visibleLines()) === unwrapped);

    if (
        readFileSync(agentFile, 'utf8') !== template + edit ||
        (await evaluate("!!document.querySelector('.htp-file__dirty')"))
    ) {
        throw new Error('Toggling word wrap changed the file on disk.');
    }

    console.log('✓ Alt+Z toggles editor word wrap without editing the file');
    await click('.htp-tabs__editors [role=tab]', 'Customizations');
    await click('.htp-sections [role=tab]', 'Agents');
    await waitFor('the new global agent to be discovered in quick chat', () =>
        centerOf('.htp-view__body tr', 'save-shortcut'),
    );
    console.log('✓ the global agent is created, discovered, and editable without a workspace');

    const enabledAgent = 'input[aria-label="Enable save-shortcut"]';
    const agentDescription = await evaluate(
        `document.querySelector('tr:has(${enabledAgent}) .htp-cell__detail')?.textContent`,
    );

    if (agentDescription !== 'Describe what this agent does and when to use it.') {
        throw new Error(`Unexpected agent description: ${agentDescription}`);
    }

    const agentCheckbox = `label:has(${enabledAgent}) .cyber-checkbox__box`;
    await evaluate(
        `document.querySelector('${agentCheckbox}').scrollIntoView({ block: 'nearest', inline: 'nearest' })`,
    );
    await click(agentCheckbox);
    await waitFor('the disabled agent to remain visible and unchecked', () =>
        evaluate(`Boolean(document.querySelector('${enabledAgent}:not(:checked):enabled'))`),
    );
    await click(agentCheckbox);
    await waitFor('the agent to be enabled again', () =>
        evaluate(`Boolean(document.querySelector('${enabledAgent}:checked:enabled'))`),
    );
    console.log('✓ the Customizations checkbox disables and restores an individual agent');

    await click('.htp-sections [role=tab]', 'Personalities');
    await click('.htp-view .cyber-dropdown__trigger', 'New');
    await click('.htp-menu--floating [role=menuitem]', 'Personality');
    await waitFor('the new personality name field', () => centerOf('.htp-dialog input'));
    await type('concise-style');
    await press('Enter', 'Enter', 13);
    const personalityFile = join(runtime.dataDir, 'personalities', 'concise-style.personality.md');
    await waitFor('the new personality to open in the editor', () =>
        centerOf('.htp-file .monaco-editor .view-line', 'communicate.'),
    );
    const personalityTemplate = readFileSync(personalityFile, 'utf8');
    await click('.htp-tabs__editors [role=tab]', 'Customizations');
    await click('.htp-view__body tr button', 'concise-style.personality.md');
    await click('.htp-file .monaco-editor .view-line', 'communicate.');
    await press('End', 'End', 35, primaryModifier);
    await type('Lead with the answer.');
    await press('s', 'KeyS', 83, primaryModifier);
    await waitFor(
        'the edited personality to be saved',
        () => readFileSync(personalityFile, 'utf8') === personalityTemplate + 'Lead with the answer.',
    );
    console.log('✓ a personal personality can be created, opened from Customizations, and edited');

    await click('.htp-tabs__editors [role=tab]', 'Customizations');
    await click('.htp-sections [role=tab]', 'Tools');
    await waitFor('the Agent Router tools option', () =>
        evaluate(
            `document.querySelector('#htp-tools-mode option[value="agent-router"]')?.textContent.includes('router, no tools')`,
        ),
    );
    await evaluate(`(() => {
        const select = document.querySelector('#htp-tools-mode');
        select.value = 'agent-router';
        select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor('Agent Router tool information', () =>
        evaluate(`document.querySelector('.htp-tools')?.textContent.includes('switches to the selected agent') &&
            !document.querySelector('.htp-tools table')`),
    );
    await click('.htp-destination', 'Settings');
    const settingsTabs = '.htp-settings__tabs [role="tab"]';
    await click(settingsTabs, 'Agent');
    await press('End', 'End', 35);
    await waitFor('keyboard navigation to the Interface settings', () =>
        evaluate(`(() => {
            const tab = document.activeElement;
            const panel = document.getElementById(tab.getAttribute('aria-controls'));
            const visible = [...document.querySelectorAll('.htp-settings [role="tabpanel"]')].filter((item) => !item.hidden);
            return tab.textContent.trim() === 'Interface' && tab.getAttribute('aria-selected') === 'true' &&
                visible.length === 1 && visible[0] === panel && panel.textContent.includes('Keyboard shortcuts');
        })()`),
    );
    await press('ArrowRight', 'ArrowRight', 39);
    await waitFor('keyboard navigation to wrap to the Agent tab', () =>
        evaluate(`document.activeElement.matches('${settingsTabs}[aria-selected="true"]') &&
            document.activeElement.textContent.trim() === 'Agent'`),
    );
    await click(settingsTabs, 'Telegram');
    await waitFor('Telegram settings with polling off', () =>
        evaluate(`(() => {
        const form = document.querySelector('.htp-settings [role="tabpanel"]:not([hidden]) .htp-telegram-fields');
        return Boolean(form?.querySelector('input[type="password"]') && !form.querySelector('input[type="checkbox"]').checked && form.querySelector('[role="status"]').textContent === 'Off');
    })()`),
    );
    console.log('✓ Telegram settings are available and disabled by default');
    const telegramAllowlist = '.htp-telegram-fields input[placeholder="Comma-separated IDs"]';
    await evaluate(`document.querySelector('${telegramAllowlist}').scrollIntoView({ block: 'center' })`);
    await click(telegramAllowlist);
    await type('123 ,  456');
    await click(settingsTabs, 'Models');
    const classifierSetting = 'select[aria-label="Classifier model"]';
    const configuredClassifier = 'openai/gpt-6-luna';
    await waitFor('the configured OpenAI decision model in settings', () =>
        evaluate(
            `Boolean(document.querySelector('${classifierSetting} option[value="${configuredClassifier}"]:enabled'))`,
        ),
    );
    const agentRouterClassifier = 'select[aria-label="Agent router classifier model"]';
    const setClassifier = (id, selector = classifierSetting) =>
        evaluate(`(() => {
        const select = document.querySelector('${selector}');
        select.value = ${JSON.stringify(id)};
        select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    const readClassifier = async (key = 'classifierModelId') =>
        (
            await (
                await fetch(`${connection.serverUrl}/htp/settings`, {
                    headers: { Authorization: `Bearer ${connection.token}` },
                })
            ).json()
        )[key];

    await setClassifier(configuredClassifier);
    await waitFor(
        'the selected classifier model to be saved',
        async () => (await readClassifier()) === configuredClassifier,
    );
    await setClassifier(configuredClassifier, agentRouterClassifier);
    await waitFor(
        'the Agent Router classifier to be saved',
        async () => (await readClassifier('agentRouterClassifierModelId')) === configuredClassifier,
    );
    await setClassifier('');
    await waitFor('the classifier model setting to clear', async () => (await readClassifier()) === null);

    if ((await readClassifier('agentRouterClassifierModelId')) !== configuredClassifier) {
        throw new Error('Clearing the Model router classifier also changed the Agent Router classifier.');
    }

    await setClassifier('', agentRouterClassifier);
    await waitFor(
        'the Agent Router classifier to clear',
        async () => (await readClassifier('agentRouterClassifierModelId')) === null,
    );
    console.log('✓ Settings saves and clears the Model and Agent Router classifiers independently');
    const keyStatus = await evaluate("window.htp.providerKeys({ type: 'status' })");

    if (typeof keyStatus.available !== 'boolean' || keyStatus.savedProviders.length !== 0) {
        throw new Error('Expected the isolated profile to report secure API key availability and no saved keys.');
    }

    if (keyStatus.available) {
        const providerPicker = 'select[aria-label="API key provider"]';
        await waitFor('the API key provider picker to offer OpenAI', () =>
            evaluate(`Boolean(document.querySelector('${providerPicker}:enabled option[value="openai"]'))`),
        );
        await evaluate(`(() => {
            const select = document.querySelector('${providerPicker}');
            select.value = 'openai';
            select.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await click('input[aria-label="Provider API key"]');
        await type('fixture-desktop-provider-key');
        await click('.htp-provider-keys button', 'Save key');
        await waitFor('the provider key to save', async () => (await text()).includes('saved securely'));

        if (readFileSync(join(runtime.dataDir, 'provider-keys.enc')).includes('fixture-desktop-provider-key')) {
            throw new Error('The provider key was stored as plaintext.');
        }

        await click('.htp-provider-keys button', 'Remove saved key');
        await waitFor('removing the saved key to restore the environment status', async () =>
            (await text()).includes('using global environment or app .env'),
        );
    } else {
        await waitFor('the unavailable keyring message', async () =>
            (await text()).includes('unlock or enable your system keyring'),
        );
    }

    console.log('✓ Models settings report secure API key availability for the desktop profile');
    await click(settingsTabs, 'Telegram');
    await waitFor('the unsaved Telegram draft after switching Settings tabs', () =>
        evaluate(`document.querySelector('${telegramAllowlist}').value === '123 ,  456'`),
    );
    await evaluate(`(() => {
        const workspace = document.querySelector('.htp-telegram-fields select');
        const scratch = [...workspace.options].find((option) => option.textContent === 'Scratch Workspace');
        workspace.value = scratch.value;
        workspace.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor('the Scratch workspace modes to load', () =>
        evaluate(
            `Boolean(document.querySelectorAll('.htp-telegram-fields select')[1]?.querySelector('option[value="ask"]'))`,
        ),
    );
    await click('.htp-telegram-fields button[type="submit"]', 'Save Telegram settings');
    await waitFor('the Telegram allowlist to save both IDs', () =>
        evaluate(`document.querySelector('${telegramAllowlist}').value === '123, 456'`),
    );
    await click('.htp-destination', 'Customizations');
    await click('.htp-destination', 'Settings');
    await waitFor('the saved Scratch workspace to load', () =>
        evaluate(
            `document.querySelector('.htp-telegram-fields select')?.selectedOptions[0]?.textContent === 'Scratch Workspace'`,
        ),
    );
    console.log('✓ Telegram settings save the Scratch workspace and a comma-separated allowlist');
    await click(settingsTabs, 'Compaction');
    const fallbackInput = '[aria-label="Fallback context window"]';
    const thresholdInput = '[aria-label="Compaction threshold percentage"]';
    const enterSetting = async (selector, value) => {
        await evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'center' })`);
        await click(selector);
        await press('a', 'KeyA', 65, primaryModifier);

        if (value) {
            await type(value);
        } else {
            await press('Backspace', 'Backspace', 8);
        }

        await press('Enter', 'Enter', 13);
    };
    const persistedSettings = async () =>
        (
            await fetch(`${connection.serverUrl}/htp/settings`, {
                headers: { Authorization: `Bearer ${connection.token}` },
            })
        ).json();

    await enterSetting(fallbackInput, '16000');
    await waitFor(
        'the new fallback context to be saved',
        async () => (await persistedSettings()).compactionContextTokens === 16_000,
    );
    await enterSetting(thresholdInput, '65');
    await waitFor(
        'the new compaction threshold to be saved',
        async () => (await persistedSettings()).compactionThresholdPercent === 65,
    );
    const chooseWorkingContext = async (mode) =>
        evaluate(`(() => {
        const select = document.querySelector('[aria-label="Working context mode"]');
        select.value = ${JSON.stringify(mode)};
        select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);

    await chooseWorkingContext('custom');
    await waitFor('the custom context budget to appear', () =>
        evaluate(`Boolean(document.querySelector('input[aria-label="Working context budget"]'))`),
    );
    await enterSetting('[aria-label="Working context budget"]', '45000');
    await waitFor(
        'the working context budget to be saved',
        async () => (await persistedSettings()).workingContextTokens === 45_000,
    );
    await chooseWorkingContext('auto');
    await waitFor(
        'automatic working context to be restored',
        async () => (await persistedSettings()).workingContextTokens === null,
    );
    const compaction = '.htp-settings__section:has([aria-label="Compaction strategy"])';
    await searchModels(compaction, 'alternate', { choose: true });
    await waitFor(
        'the summarizing model to be saved',
        async () => (await persistedSettings()).compactionModelId === 'mock/alternate',
    );
    await click(`${compaction} button.cyber-btn`, 'Use session model');
    await waitFor(
        'the summarizing model to follow the session again',
        async () => (await persistedSettings()).compactionModelId === null,
    );
    console.log('✓ Settings saves all compaction controls and can reset the summarizing model');
    await click(settingsTabs, 'Agent');
    const coAuthorInput = '[aria-label="Commit co-author"]';
    const coAuthor = 'Desktop Fixture <desktop@example.test>';
    await enterSetting(coAuthorInput, coAuthor);
    await waitFor('the co-author to be saved', async () => (await persistedSettings()).gitCoAuthor === coAuthor);
    await enterSetting(coAuthorInput, '');
    await waitFor('the co-author to be cleared', async () => (await persistedSettings()).gitCoAuthor === '');
    console.log('✓ Settings saves and clears the Git commit co-author');

    await click(settingsTabs, 'System Prompt');
    await waitFor('the edited personality to be available in System Prompt settings', () =>
        evaluate(`Array.from(document.querySelector('[aria-label="Personality"]').options)
            .some((option) => option.textContent.includes('concise-style'))`),
    );
    const promptInput = 'textarea[aria-label="Base system prompt"]';
    const systemPrompt = 'Desktop system prompt fixture.';
    const promptActions = '.htp-system-prompt > .htp-row > button';
    const clickPromptAction = async (label) => {
        await waitFor(`the ${label} button to be enabled`, () =>
            evaluate(`(() => {
                const button = [...document.querySelectorAll(${JSON.stringify(promptActions)})]
                    .find((candidate) => candidate.textContent.trim() === ${JSON.stringify(label)});
                if (!button || button.disabled) return false;
                button.scrollIntoView({ block: 'center' });
                return true;
            })()`),
        );
        await click(promptActions, label);
    };

    await evaluate(`document.querySelector(${JSON.stringify(promptInput)}).scrollIntoView({ block: 'center' })`);
    await click(promptInput);
    await press('a', 'KeyA', 65, primaryModifier);
    await type(systemPrompt);
    await clickPromptAction('Save prompt');
    await waitFor(
        'the base system prompt to save',
        async () => (await persistedSettings()).systemPrompt === systemPrompt,
    );
    await clickPromptAction('Restore default');
    await waitFor(
        'the default system prompt to be restored',
        async () => (await persistedSettings()).systemPrompt === null,
    );
    console.log('✓ Settings saves and restores the base system prompt');

    const externalFolder = join(sandbox, 'external-skills');
    mkdirSync(externalFolder);
    const reopen = await fetch(`${connection.serverUrl}/htp/workspaces/open`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: closeFixture }),
    });

    if (!reopen.ok) {
        throw new Error(`Could not reopen the workspace fixture (HTTP ${reopen.status}).`);
    }

    await click(settingsTabs, 'Workspace & data');
    const tracing = 'input[aria-label="Conversation tracing"]';
    await waitFor('conversation tracing to start turned off', () =>
        evaluate(`document.querySelector('${tracing}')?.checked === false`),
    );
    await click(`label:has(${tracing}) .cyber-switch__track`);
    await waitFor('conversation tracing to be enabled', async () => (await persistedSettings()).conversationTracing);
    await click(`label:has(${tracing}) .cyber-switch__track`);
    await waitFor(
        'conversation tracing to be disabled again',
        async () => (await persistedSettings()).conversationTracing === false,
    );
    console.log('✓ Settings can turn conversation tracing on and off');
    const grantInput = 'input[aria-label="External folder path"]';
    const workspaceChoice = await waitFor('Settings to list the reopened workspace', () =>
        evaluate(`[...document.querySelectorAll('.htp-external-folders label select option')]
            .find((option) => option.textContent === 'close-fixture')?.value`),
    );

    await evaluate(`(() => {
        const picker = document.querySelector('.htp-external-folders label select');
        picker.value = ${JSON.stringify(workspaceChoice)};
        picker.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await evaluate(`document.querySelector(${JSON.stringify(grantInput)}).scrollIntoView({ block: 'center' })`);
    await click(grantInput);
    await type(externalFolder);
    await click('.htp-external-folders button', 'Add folder');
    await waitFor('the read-only external folder to be saved for the workspace', async () =>
        (await persistedSettings()).externalFolderGrants?.some(
            (grant) =>
                grant.workspacePath === workspaceChoice &&
                grant.path === realpathSync(externalFolder) &&
                grant.access === 'read',
        ),
    );
    await click('.htp-external-folders button', 'Remove');
    await waitFor(
        'the external folder permission to be removed',
        async () => (await persistedSettings()).externalFolderGrants?.length === 0,
    );
    console.log('✓ Settings adds and revokes a read-only folder grant for the selected workspace');

    await click('.htp-new-session', 'New session');
    await searchModels('.htp-composer', 'scripted', { choose: true });

    const submitPrompt = async (value) => {
        await evaluate("document.querySelector('.htp-composer__input').focus()");
        await type(value);
        await press('Enter', 'Enter', 13);
    };

    await submitPrompt('/goal Complete the fixture [mock:goal-continue]');
    await waitFor('the goal to complete after automatic continuation', () => centerOf('.htp-goal', 'Goal completed'));
    await submitPrompt('/goal');
    await waitFor('two goal evaluations', () => centerOf('.htp-dialog__message', '2 of 12 evaluations'));
    await click('.htp-dialog button', 'Close');

    await submitPrompt('/goal Wait for input [mock:goal-wait]');
    await waitFor('the goal to request input', () => centerOf('.htp-goal', 'Goal waiting for input'));
    await waitFor('the waiting goal turn to finish', () => centerOf('.htp-composer .htp-send', 'Send'));
    await submitPrompt('/goal pause');
    await waitFor('paused goal', () => centerOf('.htp-goal', 'Goal paused'));
    await submitPrompt('/goal edit');
    await waitFor('the goal editor', () => centerOf('.htp-dialog textarea'));
    await type('Finish the revised fixture\nVerify the final result.');
    await click('.htp-dialog button', 'Save');
    await waitFor('the revised objective on the pause row', () => centerOf('.htp-goal', 'Finish the revised fixture'));
    await submitPrompt('/goal resume');
    await waitFor('the revised goal to complete', () => centerOf('.htp-goal', 'Goal completed'));
    await submitPrompt('/goal clear');
    await waitFor('cleared goal', () => centerOf('.htp-toasts', 'Goal cleared'));
    console.log('✓ goal mode starts, continues, displays progress, pauses, resumes, edits, and clears');

    await click('.htp-destination', 'Settings');
    await click(settingsTabs, 'Agent');
    await click('.htp-settings__row .cyber-dropdown__trigger', 'Manual permissions');
    await click('.htp-menu--floating [role=menuitem]', 'Allow all');
    await waitFor('Allow All to be saved as the default', async () => {
        const settings = await persistedSettings();

        return settings.permissionPreset === 'allow-all' && settings.allowExternalHostFilesByDefault === true;
    });
    await click('.htp-new-session', 'New session');
    const composerPicker = '.htp-composer .cyber-dropdown__trigger';
    await waitFor('the welcome composer to show Allow All', () => centerOf(composerPicker, 'Allow all'));
    await submitPrompt('Desktop session using default permissions');
    await waitFor('the new chat to load its Allow All permissions', () =>
        centerOf('.htp-composer:not(.htp-composer--welcome) .cyber-dropdown__trigger', 'Allow all'),
    );

    await click('.htp-new-session', 'New session');
    await click(composerPicker, 'Allow all');
    await click('.htp-menu--floating [role=menuitem]', 'Manual permissions');
    await submitPrompt('Desktop session with explicit manual permissions');
    await waitFor('the manual-override conversation to reply', async () =>
        (await text()).includes('you said: desktop session with explicit manual permissions'),
    );
    await waitFor('the new chat to load its Manual override', () =>
        centerOf('.htp-composer:not(.htp-composer--welcome) .cyber-dropdown__trigger', 'Manual permissions'),
    );
    await click('.htp-new-session', 'New session');
    await waitFor('the next desktop draft to return to the default preset', () =>
        centerOf(composerPicker, 'Allow all'),
    );
    console.log('✓ new desktop sessions inherit the current default and respect a one-chat override');

    socket.close();
    await finish();
} catch (error) {
    await finish(error instanceof Error ? error : new Error(String(error)));
}
