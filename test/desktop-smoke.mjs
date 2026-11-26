// Drives the real Electron shell through the DevTools protocol and checks the renderer end to end.
// The agent runtime runs with its scripted model, so the flow is deterministic and needs no API key.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(import.meta.url);

const projectRoot = process.cwd();
const profile = mkdtempSync(join(tmpdir(), 'htp-smoke-'));
const shots = process.env.HTP_SMOKE_SHOTS ? (mkdirSync(process.env.HTP_SMOKE_SHOTS, { recursive: true }), process.env.HTP_SMOKE_SHOTS) : undefined;
const debugPort = 9400 + Math.floor(Math.random() * 400);
// A file with a type error, placed in the workspace for the language-server check and removed again.
const smokeFile = join(projectRoot, '__htp_smoke_lsp__.ts');
rmSync(smokeFile, { force: true });
const child = spawn(require('electron'), ['.', `--remote-debugging-port=${debugPort}`, '.'], {
    cwd: projectRoot,
    env: { ...process.env, HTP_USER_DATA_DIR: profile, HTP_MOCK_MODEL: '1', OLLAMA_HOST: 'http://127.0.0.1:1' },
    stdio: ['ignore', 'pipe', 'pipe'],
});
let shellLog = '';
child.stdout.on('data', (chunk) => {
    shellLog += chunk;
});
child.stderr.on('data', (chunk) => {
    shellLog += chunk;
});

const problems = [];
// The shell must never outlive the test, whatever happens after it was spawned.
process.on('exit', () => {
    if (child.exitCode === null) {
        child.kill('SIGKILL');
    }
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => process.exit(1));
}
const finish = async (code) => {
    child.kill('SIGTERM');
    await delay(1500);
    if (child.exitCode === null) {
        child.kill('SIGKILL');
    }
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
            problems.push(`console.${message.params.type}: ${message.params.args.map((argument) => argument.value ?? argument.description ?? '').join(' ')}`);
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
            throw new Error(message.result.exceptionDetails.exception?.description ?? message.result.exceptionDetails.text);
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
        throw new Error(`Timed out waiting for: ${label}\nPage text: ${(await text()).slice(0, 1200)}\nProblems: ${problems.join('\n')}`);
    };
    const press = async (key, code, keyCode, modifiers = 0) => {
        await command('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: keyCode, modifiers });
        await command('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, modifiers });
    };
    const type = (value) => command('Input.insertText', { text: value });
    /** Clicks the first element matching a CSS selector whose text includes `contains`. */
    const click = (selector, contains) =>
        evaluate(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => ${contains === undefined ? 'true' : `e.textContent.includes(${JSON.stringify(contains)})`}); if (!el) return false; el.click(); return true; })()`);

    await command('Runtime.enable');
    await command('Log.enable');
    await command('Page.enable');

    await waitFor('the welcome screen with the workspace open', async () => {
        const body = await text();
        return body.includes("what's the move") && body.includes('runtime online') && !body.includes('opening ') ? body : false;
    }, 60000);
    if (!(await text()).includes('harness-the-power')) {
        const bootstrap = await evaluate('window.htp.bootstrap()').catch((cause) => String(cause));
        throw new Error(`The workspace passed on the command line was not opened. Bootstrap: ${JSON.stringify(bootstrap)}\nPage: ${(await text()).slice(0, 900)}`);
    }
    await shot('01-welcome');
    console.log('✓ welcome screen with a running runtime and the workspace open');

    await evaluate("document.querySelector('.htp-composer__input').focus()");
    await type('List the root files [mock:files]');
    await shot('02-composer');
    await press('Enter', 'Enter', 13);
    const firstTurn = await waitFor('the scripted tool call and reply', async () => {
        const body = await text();
        return body.includes('find_files') && body.includes('package.json') && !body.includes('agent is working') ? body : false;
    });
    console.log('first turn page text:', firstTurn.slice(0, 1500).replaceAll('\n', ' | '));
    if (!firstTurn.includes('package.json')) {
        throw new Error('The tool result did not list workspace files');
    }
    await shot('03-session');
    console.log('✓ session created, tool call rendered, reply streamed');

    await waitFor('the session in the sidebar', () => evaluate("!!document.querySelector('.htp-session--active')"));
    const sandbox = JSON.parse(await evaluate("JSON.stringify({ node: typeof window.require, process: typeof window.process })"));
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

    // Open a file from the Files panel; Monaco must load from the app:// origin under the CSP.
    await click('.htp-vtab', 'Files');
    await waitFor('the file tree', () => evaluate("[...document.querySelectorAll('.htp-filerow')].some((e) => e.textContent.trim() === 'package.json')"), 15000);
    await click('.htp-filerow', 'package.json');
    await waitFor('Monaco to render', () => evaluate("!!document.querySelector('.monaco-editor')"), 20000);
    await waitFor('the file content in Monaco', () => evaluate("document.querySelector('.monaco-editor')?.textContent.includes('harness-the-power')"), 20000).catch(async (cause) => {
        const diagnostics = await evaluate(`JSON.stringify({ host: document.querySelector('.htp-monaco__host')?.getBoundingClientRect().toJSON(), editor: document.querySelector('.monaco-editor')?.getBoundingClientRect().toJSON(), lines: document.querySelectorAll('.view-line').length, require: typeof window.require, monaco: typeof window.monaco, loader: !!document.querySelector('script[data-htp-monaco]'), html: document.querySelector('.htp-monaco')?.innerHTML.slice(0, 400), workers: typeof Worker })`);
        throw new Error(`${cause.message.split('\n')[0]}\nMonaco diagnostics: ${diagnostics}`);
    });
    await shot('05-editor');
    console.log('✓ Monaco opened a file from the workspace');

    // An edit that was not saved survives switching to another tab and back. It is undone afterwards; nothing is written to disk.
    const focusEditor = () => evaluate("document.querySelector('.monaco-editor .inputarea')?.focus()");
    await focusEditor();
    await type('// htp smoke');
    await waitFor('the unsaved marker', async () => (await text()).includes('unsaved'));
    await click('.htp-destination', 'Customizations');
    await waitFor('the customizations view', async () => {
        const body = await text();
        return body.includes('read from the copilot') && body.includes('skills') ? body : false;
    });
    await shot('06-customizations');
    console.log('✓ customizations view lists discovered configuration');
    await click('.htp-tab__select', 'package.json');
    await waitFor('the unsaved edit kept across tabs', async () => ((await text()).includes('unsaved') ? true : false));
    await focusEditor();
    await press('z', 'KeyZ', 90, 2);
    await waitFor('the file back to its saved content', async () => ((await text()).includes('unsaved') ? false : true));
    await click('.htp-tab__close[aria-label="Close package.json"]');
    await click('.htp-vtab', 'Files');
    await click('.htp-filerow--entry', 'package.json');
    await waitFor('a closed file to open again', async () => evaluate("document.querySelector('.monaco-editor')?.textContent.includes('harness-the-power') ?? false"), 20000);
    console.log('✓ unsaved edit kept across tabs; a closed file opens again');

    // Language servers: a type error is marked in Monaco, and hovering it shows the server's message.
    writeFileSync(smokeFile, "export const smokeValue: number = 'text';\nexport const smokeUsed = smokeValue;\n");
    try {
        await waitFor('the new file in the tree', () => click('.htp-vtab', 'Files').then(() => click('.htp-filerow--entry', '__htp_smoke_lsp__.ts')), 15000);
        await waitFor('Monaco to mark the type error', () => evaluate("!!document.querySelector('.monaco-editor .squiggly-error')"), 30000);
        await shot('07-lsp-marker');
        const box = JSON.parse(await evaluate("JSON.stringify(document.querySelector('.monaco-editor .squiggly-error').getBoundingClientRect().toJSON())"));
        await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x + 4, y: box.y + box.height / 2 });
        await delay(60);
        await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x + 7, y: box.y + box.height / 2 });
        await waitFor('the hover with the diagnostic', async () => {
            const hover = await evaluate("document.querySelector('.monaco-editor .monaco-hover')?.textContent ?? ''");
            return /string/i.test(hover) ? hover : false;
        }, 15000);
        console.log('✓ language server marked a type error and answered a hover in Monaco');
    } finally {
        rmSync(smokeFile, { force: true });
    }
    await click('.htp-tab__close', 'Close __htp_smoke_lsp__.ts');

    // Automations: create one from the form, run it on demand, open its session, and delete it again.
    await click('.htp-destination', 'Automations');
    await waitFor('the empty automations view', async () => (await text()).includes('no automations yet'));
    await click('.htp-automations .cyber-btn', 'New automation');
    await waitFor('the new automation form', () => evaluate("!!document.querySelector('.htp-automations__form input')"));
    await evaluate("document.querySelector('.htp-automations__form input').focus()");
    await type('Smoke check');
    await evaluate("document.querySelector('.htp-automations__form textarea').focus()");
    await type('List the root files [mock:files]');
    await shot('08-automation-form');
    await click('.htp-automations__form button[type=submit]');
    await waitFor('the automation listed and active', async () => {
        const body = await text();
        return !(await evaluate("!!document.querySelector('.htp-automations__form')")) && body.includes('smoke check') && body.includes('every hour') && body.includes('active') ? body : false;
    });
    console.log('✓ automation created from the form');
    await click('.htp-automations__item .cyber-btn', 'Run now');
    await waitFor('the run on demand recorded', async () => (await text()).includes('last run'));
    await click('.htp-automations__item .cyber-btn', 'Open session');
    await waitFor('the reply of the automation run', async () => {
        const body = await text();
        return body.includes('i listed the workspace root') && !body.includes('agent is working') ? body : false;
    });
    await shot('09-automation-session');
    console.log('✓ automation ran on demand into a session of its own');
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
        console.error('--- runtime log ---\n' + readFileSync(join(profile, 'logs', 'runtime.log'), 'utf8').slice(-3000));
    } catch {
        // No runtime log was written.
    }
    await finish(1);
} finally {
    if (!shots) {
        rmSync(profile, { recursive: true, force: true });
    }
}
