// Drives the real Electron shell through the DevTools protocol and checks the renderer end to end.
// The agent runtime runs with its scripted model, so the flow is deterministic and needs no API key.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { MCP_SERVER_SOURCE } from './helpers/fixture.mjs';

const require = createRequire(import.meta.url);

const projectRoot = process.cwd();
const profile = mkdtempSync(join(tmpdir(), 'htp-smoke-'));
const shots = process.env.HTP_SMOKE_SHOTS
    ? (mkdirSync(process.env.HTP_SMOKE_SHOTS, { recursive: true }), process.env.HTP_SMOKE_SHOTS)
    : undefined;
/** Removes the browser profile, which keeps a copy of the app and is of no use once the test is over. */
const cleanupProfile = () => {
    if (!shots) {
        rmSync(profile, { recursive: true, force: true });
    }
};

const debugPort = 9400 + Math.floor(Math.random() * 400);
// The test reads its own Copilot folder, so the user's MCP servers and instructions never take part in it.
const copilotHome = join(profile, 'copilot-home');
mkdirSync(join(copilotHome), { recursive: true });
writeFileSync(join(copilotHome, 'mcp-server.cjs'), MCP_SERVER_SOURCE);
writeFileSync(
    join(copilotHome, 'mcp-config.json'),
    JSON.stringify({
        mcpServers: {
            userServer: { type: 'stdio', command: 'node', args: [join(copilotHome, 'mcp-server.cjs')] },
            brokenServer: { type: 'stdio', command: 'node', args: ['-e', 'process.exit(1)'] },
        },
    }),
);
// A workspace MCP server for the trust check, written into the project for the duration of the test.
const smokeMcp = join(projectRoot, '.mcp.json');
const SMOKE_MCP = {
    mcpServers: { htpSmokeWorkspace: { type: 'stdio', command: 'node', args: [join(copilotHome, 'mcp-server.cjs')] } },
};
const removeSmokeMcp = () => {
    try {
        if (JSON.parse(readFileSync(smokeMcp, 'utf8')).mcpServers?.htpSmokeWorkspace) {
            rmSync(smokeMcp, { force: true });
        }
    } catch {
        // There is no such file, or it is the project's own.
    }
};
removeSmokeMcp();
// Written before the shell starts, because the workspace is scanned when it is opened.
let workspaceMcpWritten = false;
if (existsSync(smokeMcp)) {
    console.warn('The project has its own .mcp.json: the workspace MCP server check is skipped.');
} else {
    writeFileSync(smokeMcp, JSON.stringify(SMOKE_MCP, null, 4) + '\n');
    workspaceMcpWritten = true;
}
// A file with a type error, placed in the workspace for the language-server check and removed again.
const smokeFile = join(projectRoot, '__htp_smoke_lsp__.ts');
rmSync(smokeFile, { force: true });
// The plan the scripted model writes in Plan mode. `.htp/` is the harness's own folder in a workspace.
const smokePlan = join(projectRoot, '.htp', 'plans', 'mock-plan.md');
const removeSmokePlan = () => {
    rmSync(smokePlan, { force: true });
    for (const folder of [join(projectRoot, '.htp', 'plans'), join(projectRoot, '.htp')]) {
        try {
            rmdirSync(folder);
        } catch {
            // The folder is not empty, so it holds something else and stays.
        }
    }
};
removeSmokePlan();
// What the scripted model writes into the workspace during the Automations check; removed again afterwards.
const mockNote = join(projectRoot, 'mock-note.md');
const MOCK_NOTE_CONTENT = '# Mock note\n\nWritten by the scripted mock model.\n';
const removeMockNote = () => {
    try {
        if (readFileSync(mockNote, 'utf8') === MOCK_NOTE_CONTENT) {
            rmSync(mockNote, { force: true });
        }
    } catch {
        // There is no such file.
    }
};
removeMockNote();
/** Removes everything the test writes into the project itself. Safe to call more than once. */
const cleanupProject = () => {
    rmSync(smokeFile, { force: true });
    removeSmokeMcp();
    removeMockNote();
    removeSmokePlan();
};
const child = spawn(require('electron'), ['.', `--remote-debugging-port=${debugPort}`, '.'], {
    cwd: projectRoot,
    env: {
        ...process.env,
        HTP_USER_DATA_DIR: profile,
        HTP_MOCK_MODEL: '1',
        OLLAMA_HOST: 'http://127.0.0.1:1',
        HTP_OFFSCREEN: '1',
        COPILOT_HOME: copilotHome,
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

const problems = [];
// The shell and the processes it spawns must never outlive the test, whatever happens after it was spawned. The child
// leads its own process group, so one signal reaches the renderer and the agent runtime as well.
process.on('exit', () => {
    cleanupProject();
    cleanupProfile();
    try {
        process.kill(-child.pid, 'SIGKILL');
    } catch {
        // The group is already gone.
    }
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => process.exit(1));
}
const finish = async (code) => {
    cleanupProject();
    child.kill('SIGTERM');
    await delay(1500);
    if (child.exitCode === null) {
        child.kill('SIGKILL');
    }
    // The process ends with this function, so nothing after the call would run: clean up here.
    cleanupProfile();
    console.log(code === 0 ? 'DESKTOP SMOKE PASSED' : 'DESKTOP SMOKE FAILED');
    process.exit(code);
};

try {
    let target;
    for (let attempt = 0; attempt < 150 && !target; attempt += 1) {
        await delay(200);
        try {
            const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json();
            target = targets.find((entry) => entry.type === 'page' && !entry.url.startsWith('devtools'));
        } catch {
            // DevTools endpoint is not up yet.
        }
    }
    if (!target) {
        throw new Error(`Window did not appear.\n${shellLog.slice(-3000)}`);
    }
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
        socket.onopen = resolve;
        socket.onerror = reject;
    });
    let nextId = 0;
    const pending = new Map();
    socket.onmessage = (event) => {
        const message = JSON.parse(event.data);
        if (message.id && pending.has(message.id)) {
            pending.get(message.id)(message);
            pending.delete(message.id);
            return;
        }
        if (message.method === 'Runtime.exceptionThrown') {
            const { text, exception } = message.params.exceptionDetails;
            problems.push(`${text} ${exception?.description ?? ''}`);
        }
        if (message.method === 'Log.entryAdded' && ['error', 'warning'].includes(message.params.entry.level)) {
            problems.push(`${message.params.entry.level}: ${message.params.entry.text}`);
        }
        if (message.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(message.params.type)) {
            problems.push(
                `console.${message.params.type}: ${message.params.args.map((argument) => argument.value ?? argument.description ?? '').join(' ')}`,
            );
        }
    };
    const command = async (method, params = {}) => {
        const id = ++nextId;
        socket.send(JSON.stringify({ id, method, params }));
        return new Promise((resolve) => pending.set(id, resolve));
    };
    const evaluate = async (expression) => {
        const message = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (message.result?.exceptionDetails) {
            throw new Error(
                message.result.exceptionDetails.exception?.description ?? message.result.exceptionDetails.text,
            );
        }
        return message.result?.result?.value;
    };
    /** Page text, lower-cased: cybercore sets headings in uppercase. */
    const text = async () => ((await evaluate('document.body.innerText')) ?? '').toLowerCase();
    const shot = async (name) => {
        if (!shots) {
            return;
        }
        const { result } = await command('Page.captureScreenshot', { format: 'png' });
        writeFileSync(join(shots, `${name}.png`), Buffer.from(result.data, 'base64'));
    };
    const waitFor = async (label, predicate, timeoutMs = 30000) => {
        for (const start = performance.now(); performance.now() - start < timeoutMs; await delay(300)) {
            const value = await predicate();
            if (value) {
                return value;
            }
        }
        await shot('99-failure');
        throw new Error(
            `Timed out waiting for: ${label}\nPage text: ${(await text()).slice(0, 1200)}\nProblems: ${problems.join('\n')}`,
        );
    };
    const press = async (key, code, keyCode, modifiers = 0) => {
        await command('Input.dispatchKeyEvent', {
            type: 'keyDown',
            key,
            code,
            windowsVirtualKeyCode: keyCode,
            modifiers,
        });
        await command('Input.dispatchKeyEvent', {
            type: 'keyUp',
            key,
            code,
            windowsVirtualKeyCode: keyCode,
            modifiers,
        });
    };
    const type = (value) => command('Input.insertText', { text: value });
    /**
     * Whether an editor on screen shows `needle`, compared without whitespace: Monaco positions tokens with CSS, so the
     * spacing between them is not part of the text. Tabs stay mounted while hidden, so hidden editors are left out.
     */
    const visibleEditorHas = (needle) =>
        evaluate(
            `[...document.querySelectorAll('.htp-monaco__host')].filter((e) => e.getBoundingClientRect().height > 0).some((e) => e.textContent.replace(/\\s+/g, '').includes(${JSON.stringify(needle.replace(/\s+/g, ''))}))`,
        );
    /** Clicks at viewport coordinates. */
    const clickAt = async (x, y) => {
        await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await command('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
        await command('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    };
    /** Clicks the first element matching a CSS selector whose text includes `contains`. */
    const click = (selector, contains) =>
        evaluate(
            `(() => { const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => ${contains === undefined ? 'true' : `e.textContent.includes(${JSON.stringify(contains)})`}); if (!el) return false; el.click(); return true; })()`,
        );

    await command('Runtime.enable');
    await command('Log.enable');
    await command('Page.enable');

    await waitFor(
        'the welcome screen with the workspace open',
        async () => {
            const body = await text();
            return body.includes("what's the move") && body.includes('runtime online') && !body.includes('opening ')
                ? body
                : false;
        },
        60000,
    );
    // The shell shows the folder by its name, which is not fixed: a Git worktree, for one, has another.
    if (!(await text()).includes(basename(projectRoot).toLowerCase())) {
        const bootstrap = await evaluate('window.htp.bootstrap()').catch((cause) => String(cause));
        throw new Error(
            `The workspace passed on the command line was not opened. Bootstrap: ${JSON.stringify(bootstrap)}\nPage: ${(await text()).slice(0, 900)}`,
        );
    }
    await shot('01-welcome');
    console.log('✓ welcome screen with a running runtime and the workspace open');

    // Nothing a folder defines runs before it is trusted. The sidebar says what is waiting, and the tables show the servers.
    await waitFor(
        'the prompt to trust the workspace',
        () => evaluate("document.querySelector('.htp-trust')?.textContent.includes('Trust this workspace') ?? false"),
        15000,
    );
    const reasons = await evaluate("document.querySelector('.htp-trust')?.title ?? ''");
    // The prompt names what the folder holds. Only the server this test wrote is certain to be there: a `.env` in the
    // developer's own checkout is not part of the repository, and a fresh checkout has none.
    if (workspaceMcpWritten && !/1 MCP server/.test(reasons)) {
        throw new Error(`The trust prompt does not name what waits: ${reasons}`);
    }
    await click('.htp-destination', 'Customizations');
    await waitFor('the customizations view', async () => {
        const body = await text();
        return body.includes('read from the copilot') && body.includes('skills') ? body : false;
    });
    const rowText = (name) =>
        evaluate(
            `[...document.querySelectorAll('table tr')].map((e) => e.textContent).find((value) => value.includes(${JSON.stringify(name)})) ?? ''`,
        );
    await click('[role=tab]', 'MCP servers');
    await waitFor(
        "the user's server to connect and the broken one to explain itself",
        async () => {
            const user = await rowText('userServer');
            const broken = await rowText('brokenServer');
            return /connected/i.test(user) &&
                /1 tools?/i.test(user) &&
                /error/i.test(broken) &&
                broken.length > 'brokenServerusererror'.length + 20
                ? true
                : false;
        },
        20000,
    );
    if (workspaceMcpWritten && !/waiting for trust/i.test(await rowText('htpSmokeWorkspace'))) {
        throw new Error(
            `The workspace server does not show that it waits for trust: ${await rowText('htpSmokeWorkspace')}`,
        );
    }
    await shot('01b-mcp-servers');
    console.log(
        '✓ MCP servers table: user servers run, a failing one explains itself, a workspace server waits for trust',
    );
    await click('[role=tab]', 'Language servers');
    await waitFor('the bundled TypeScript server in the table', async () =>
        /typescript/i.test(await rowText('typescript')) ? true : false,
    );
    console.log('✓ language servers table lists the bundled TypeScript server');
    if (workspaceMcpWritten) {
        await evaluate("document.querySelector('.htp-trust')?.click()");
        await click('[role=tab]', 'MCP servers');
        await waitFor(
            'the trusted workspace server to connect',
            async () => (/connected/i.test(await rowText('htpSmokeWorkspace')) ? true : false),
            20000,
        );
        await waitFor('the trust prompt to disappear', () => evaluate("!document.querySelector('.htp-trust')"));
        console.log('✓ trusting the workspace starts its server');
    }
    // Back to the conversation, which is the first tab.
    await evaluate("document.querySelector('.htp-tabs > button.htp-tab')?.click()");

    await evaluate("document.querySelector('.htp-composer__input').focus()");
    await type('List the root files [mock:files]');
    await shot('02-composer');
    await press('Enter', 'Enter', 13);
    const firstTurn = await waitFor('the scripted tool call and reply', async () => {
        const body = await text();
        return body.includes('find_files') && body.includes('package.json') && !body.includes('agent is working')
            ? body
            : false;
    });
    console.log('first turn page text:', firstTurn.slice(0, 1500).replaceAll('\n', ' | '));
    if (!firstTurn.includes('package.json')) {
        throw new Error('The tool result did not list workspace files');
    }
    await shot('03-session');
    console.log('✓ session created, tool call rendered, reply streamed');

    await waitFor('the session in the sidebar', () => evaluate("!!document.querySelector('.htp-session--active')"));
    const sandbox = JSON.parse(
        await evaluate('JSON.stringify({ node: typeof window.require, process: typeof window.process })'),
    );
    if (sandbox.node !== 'undefined' || sandbox.process !== 'undefined') {
        throw new Error('Node.js is exposed to the renderer');
    }
    console.log('✓ renderer is sandboxed');

    // A question from the agent renders as an interactive card; answering continues the run.
    await click('.htp-new-session');
    await waitFor('the welcome screen again', async () => (await text()).includes("what's the move"));
    await evaluate("document.querySelector('.htp-composer__input').focus()");
    await type('[mock:ask]');
    await press('Enter', 'Enter', 13);
    await waitFor('the question card', () => evaluate("!!document.querySelector('.htp-interaction')"));
    await shot('04-question');
    await click('.htp-option', 'Magenta');
    await waitFor('the answer acknowledged', async () => (await text()).includes('you chose'));
    console.log('✓ ask_user card answered and the run continued');

    // Plan mode: the plan is written to a file, reviewed in the conversation, and approval carries it out in Agent mode.
    await click('.htp-new-session');
    await waitFor('the welcome screen before planning', async () => (await text()).includes("what's the move"));
    await evaluate(
        "[...document.querySelectorAll('.htp-composer .cyber-dropdown__trigger')].find((e) => e.textContent.trim() === 'Agent')?.click()",
    );
    await waitFor('the agent menu', () => evaluate("!!document.querySelector('[role=menuitem]')"));
    await click('[role=menuitem]', 'Plan');
    await evaluate("document.querySelector('.htp-composer__input').focus()");
    await type('[mock:plan]');
    await press('Enter', 'Enter', 13);
    await waitFor(
        'the plan card with the plan in it',
        async () => {
            const card = await evaluate("document.querySelector('.htp-plan')?.textContent ?? ''");
            return /mock plan/i.test(card) && !card.includes('Loading') ? card : false;
        },
        20000,
    );
    await shot('05-plan-card');
    await click('.htp-plan .cyber-btn', 'Open file');
    // The conversation shows the plan's file name in the tool call too, so wait for the plan pane itself to be the one on screen.
    await waitFor('the plan opened in a tab', () =>
        evaluate(
            "(() => { const pane = document.querySelector('.htp-file--document'); return !!pane && pane.getBoundingClientRect().height > 0 && /scripted mock model/i.test(pane.textContent); })()",
        ),
    );
    if (!existsSync(smokePlan)) {
        throw new Error('Plan mode did not write the plan file into the workspace');
    }
    // The conversation is the first tab.
    await evaluate("document.querySelector('.htp-tabs > button.htp-tab')?.click()");
    await waitFor('back in the conversation', () =>
        evaluate(
            "(() => { const card = document.querySelector('.htp-plan'); return !!card && card.getBoundingClientRect().height > 0 && !card.querySelector('button[type=submit]')?.disabled; })()",
        ),
    );
    await click('.htp-plan button[type=submit]', 'Approve and build');
    await waitFor('the run continue after approval, in Agent mode', async () => {
        const body = await text();
        const mode = await evaluate(
            "[...document.querySelectorAll('.htp-composer .cyber-dropdown__trigger')].find((e) => /Agent|Plan|Ask/.test(e.textContent))?.textContent.trim() ?? ''",
        );
        return body.includes('plan review answered') && !body.includes('agent is working') && mode === 'Agent'
            ? body
            : false;
    });
    await shot('05b-plan-approved');
    console.log('✓ Plan mode wrote only the plan, the plan opened in a tab, and approval continued in Agent mode');
    try {
        removeSmokePlan();
    } catch {
        // Left for the cleanup at the end.
    }

    // Open a file from the Files panel; Monaco must load from the app:// origin under the CSP.
    await click('.htp-vtab', 'Files');
    await waitFor(
        'the file tree',
        () =>
            evaluate(
                "[...document.querySelectorAll('.htp-filerow')].some((e) => e.textContent.trim() === 'package.json')",
            ),
        15000,
    );
    await click('.htp-filerow', 'package.json');
    await waitFor('Monaco to render', () => evaluate("!!document.querySelector('.monaco-editor')"), 20000);
    await waitFor(
        'the file content in Monaco',
        () => evaluate("document.querySelector('.monaco-editor')?.textContent.includes('harness-the-power')"),
        20000,
    ).catch(async (cause) => {
        const diagnostics = await evaluate(
            `JSON.stringify({ host: document.querySelector('.htp-monaco__host')?.getBoundingClientRect().toJSON(), editor: document.querySelector('.monaco-editor')?.getBoundingClientRect().toJSON(), lines: document.querySelectorAll('.view-line').length, require: typeof window.require, monaco: typeof window.monaco, loader: !!document.querySelector('script[data-htp-monaco]'), html: document.querySelector('.htp-monaco')?.innerHTML.slice(0, 400), workers: typeof Worker })`,
        );
        throw new Error(`${cause.message.split('\n')[0]}\nMonaco diagnostics: ${diagnostics}`);
    });
    await shot('05-editor');
    console.log('✓ Monaco opened a file from the workspace');

    await click('.htp-destination', 'Customizations');
    await waitFor('the customizations view', async () => {
        const body = await text();
        return body.includes('read from the copilot') && body.includes('skills') ? body : false;
    });
    await shot('06-customizations');
    console.log('✓ customizations view lists discovered configuration');

    // Language servers: a type error is marked in Monaco, and hovering it shows the server's message.
    // Monaco 0.57 takes typing through a native edit context, and falls back to a hidden textarea where the browser lacks one.
    const focusEditor = () =>
        evaluate(
            "document.querySelector('.monaco-editor .native-edit-context, .monaco-editor textarea.inputarea')?.focus()",
        );
    const smokeName = '__htp_smoke_lsp__.ts';
    writeFileSync(smokeFile, "export const smokeValue: number = 'text';\nexport const smokeUsed = smokeValue;\n");
    try {
        // The file is new to the repository, so it belongs to the workspace's changes and opens from there as a diff.
        await click('.htp-vtab', 'Changes');
        await click('[aria-label="Refresh changes"]');
        await waitFor(
            'the untracked file among the changes',
            () => click('.htp-filerow:not(.htp-filerow--entry)', smokeName),
            15000,
        );
        await waitFor('the diff of the new file', () => visibleEditorHas('smokeValue'), 20000);
        console.log('✓ a new file is listed under Changes and opens as a diff');
        await waitFor(
            'the new file in the tree',
            () => click('.htp-vtab', 'Files').then(() => click('.htp-filerow--entry', smokeName)),
            15000,
        );
        await waitFor(
            'Monaco to mark the type error',
            () =>
                evaluate(
                    "[...document.querySelectorAll('.monaco-editor .squiggly-error')].some((e) => e.getBoundingClientRect().width > 0)",
                ),
            30000,
        );
        await shot('07-lsp-marker');
        const box = JSON.parse(
            await evaluate(
                "JSON.stringify([...document.querySelectorAll('.monaco-editor .squiggly-error')].map((e) => e.getBoundingClientRect().toJSON()).find((rect) => rect.width > 0) ?? null)",
            ),
        );
        if (!box) {
            throw new Error('No visible error marker to hover');
        }
        await waitFor(
            'the hover with the diagnostic',
            async () => {
                // The hover opens once the pointer comes to rest on the marked text, so approach it and then leave it still.
                const y = box.y + box.height / 2;
                await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x - 30, y });
                await delay(100);
                await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x + 4, y });
                await delay(900);
                const hover = await evaluate(
                    "[...document.querySelectorAll('.monaco-editor .monaco-hover')].map((e) => e.textContent).join(' ')",
                );
                return /string/i.test(hover) ? hover : false;
            },
            20000,
        );
        console.log('✓ language server marked a type error and answered a hover in Monaco');

        // An edit that is not saved survives switching to another tab and back, and is gone once the tab is closed.
        // Clicking the empty space below the last line dismisses the hover and puts the cursor at the end of the document.
        const lines = JSON.parse(
            await evaluate(
                "JSON.stringify([...document.querySelectorAll('.htp-monaco__host')].map((e) => e.getBoundingClientRect().toJSON()).find((rect) => rect.height > 0) ?? null)",
            ),
        );
        if (!lines || lines.height < 60) {
            throw new Error('The editor does not show enough space to click below its last line');
        }
        await clickAt(lines.x + lines.width - 60, lines.y + lines.height - 24);
        await focusEditor();
        await type('// kept across tabs');
        await waitFor('the unsaved marker', async () => (await text()).includes('unsaved'));
        await click('.htp-tab__select', 'Customizations');
        // The file has two tabs, a diff and the file itself; the file tab was opened last.
        await evaluate(
            `[...document.querySelectorAll('.htp-tab__select')].filter((e) => e.textContent.includes(${JSON.stringify(smokeName)})).at(-1)?.click()`,
        );
        await waitFor('the unsaved edit kept across tabs', () => visibleEditorHas('// kept across tabs'));
        await click(`.htp-tab__close[aria-label="Close ${smokeName}"]`);
        await click('.htp-vtab', 'Files');
        await click('.htp-filerow--entry', smokeName);
        await waitFor(
            'the closed file opened again from disk',
            async () =>
                (await visibleEditorHas('smokeValue')) && !(await visibleEditorHas('kept across tabs')) ? true : false,
            20000,
        );
        console.log('✓ unsaved edit kept across tabs; a closed file opens again from disk');
        await click(`.htp-tab__close[aria-label="Close ${smokeName}"]`);
    } finally {
        rmSync(smokeFile, { force: true });
    }

    // Automations: create one from the form, run it on demand, open its session, and delete it again.
    await click('.htp-destination', 'Automations');
    await waitFor('the empty automations view', async () => (await text()).includes('no automations yet'));
    await click('.htp-automations .cyber-btn', 'New automation');
    await waitFor('the new automation form', () =>
        evaluate("!!document.querySelector('.htp-automations__form input')"),
    );
    await evaluate("document.querySelector('.htp-automations__form input').focus()");
    await type('Smoke check');
    await evaluate("document.querySelector('.htp-automations__form textarea').focus()");
    await type('Take a note [mock:write]');
    await shot('08-automation-form');
    await click('.htp-automations__form button[type=submit]');
    await waitFor('the automation listed and active', async () => {
        const body = await text();
        return !(await evaluate("!!document.querySelector('.htp-automations__form')")) &&
            body.includes('smoke check') &&
            body.includes('every hour') &&
            body.includes('active')
            ? body
            : false;
    });
    console.log('✓ automation created from the form');
    await click('.htp-automations__item .cyber-btn', 'Open session');
    await waitFor('the session of the automation', async () => (await text()).includes('smoke check'));
    // The file tree stays open while the agent runs: what it edits must appear in it without a manual refresh.
    await click('.htp-vtab', 'Files');
    const treeHas = (name) =>
        evaluate(
            `[...document.querySelectorAll('.htp-filerow__name')].some((e) => e.textContent.trim() === ${JSON.stringify(name)})`,
        );
    await waitFor(
        'the file tree before the run',
        async () => (await treeHas('package.json')) && !(await treeHas('mock-note.md')),
    );
    // The button sits in a hidden tab; a click on it still reaches the handler.
    await click('.htp-automations__item .cyber-btn', 'Run now');
    try {
        await waitFor('the file the agent wrote to appear in the open file tree', () => treeHas('mock-note.md'), 30000);
        await waitFor('the reply of the automation run', async () => {
            const body = await text();
            return body.includes('created mock-note.md') && !body.includes('agent is working') ? body : false;
        });
        await shot('09-automation-session');
        console.log('✓ automation ran on demand into a session of its own; its edit appeared in the open file tree');
    } finally {
        removeMockNote();
    }
    await click('.htp-tab__select', 'Automations');
    await click('.htp-automations__item [aria-label="Delete automation"]');
    await click('.htp-automations__item .cyber-btn', 'Delete it');
    await waitFor('the automation deleted', async () => (await text()).includes('no automations yet'));
    console.log('✓ automation deleted');

    const problemsAfterBoot = problems.filter((problem) => !/MESA-LOADER|Vaapi|vaapi|GPU process|dbus/i.test(problem));
    if (problemsAfterBoot.length > 0) {
        throw new Error(`Renderer reported problems:\n${problemsAfterBoot.join('\n')}`);
    }
    await finish(0);
} catch (error) {
    console.error(error.message.slice(0, 3000));
    try {
        console.error(
            '--- runtime log ---\n' + readFileSync(join(profile, 'logs', 'runtime.log'), 'utf8').slice(-3000),
        );
    } catch {
        // No runtime log was written.
    }
    await finish(1);
}
