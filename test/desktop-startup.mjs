// Starts the app the way a user starts it who has no project: no folder on the command line, and the data folder in
// its default place. Checks that the data folder keeps its name, that models and modes are offered without a project,
// and that a chat and an automation work without one.
//
//   node test/desktop-startup.mjs     from the project folder, after `npm run build`
//   HTP_SMOKE_SHOTS=<folder>          also saves a screenshot of each picker
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(import.meta.url);

const projectRoot = process.cwd();
const sandbox = mkdtempSync(join(tmpdir(), 'htp-startup-'));
// Electron keeps the data of an app in a folder named after it, under the config folder. Both are redirected here, so
// that the test neither reads nor writes what belongs to the user's own installation.
const configHome = join(sandbox, 'config');
const copilotHome = join(sandbox, 'copilot-home');
mkdirSync(configHome);
mkdirSync(copilotHome);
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
let pageText = () => '';
const finish = (error) => {
    child.kill('SIGTERM');
    if (error) {
        console.error(error.message);
        console.error(`Facts: ${JSON.stringify(facts)}`);
        void pageText().then((page) => console.error(`--- page ---\n${page.slice(0, 1500)}`));
        if (shellLog.trim()) {
            console.error(`--- shell log ---\n${shellLog.slice(-2000)}`);
        }
        const logFile = join(facts.dataDir ?? configHome, 'logs', 'runtime.log');
        if (existsSync(logFile)) {
            console.error(`--- runtime log ---\n${readFileSync(logFile, 'utf8').slice(-3000)}`);
        }
    }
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
    socket.onmessage = (event) => {
        const message = JSON.parse(event.data);
        if (message.id && waiting.has(message.id)) {
            waiting.get(message.id)(message);
            waiting.delete(message.id);
        }
    };
    const command = (method, params = {}) =>
        new Promise((resolve) => {
            const id = ++nextId;
            waiting.set(id, resolve);
            socket.send(JSON.stringify({ id, method, params }));
        });
    const evaluate = async (expression) => {
        const message = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (message.result?.exceptionDetails) {
            throw new Error(
                message.result.exceptionDetails.exception?.description ?? message.result.exceptionDetails.text,
            );
        }
        return message.result?.result?.value;
    };
    const text = async () => ((await evaluate('document.body.innerText')) ?? '').toLowerCase();
    pageText = text;
    const shot = async (name) => {
        if (!shots) {
            return;
        }
        const { result } = await command('Page.captureScreenshot', { format: 'png' });
        writeFileSync(join(shots, `${name}.png`), Buffer.from(result.data, 'base64'));
    };
    const waitFor = async (label, probe, timeout = 15000) => {
        for (let waited = 0; waited < timeout; waited += 150) {
            const value = await probe();
            if (value) {
                return value;
            }
            await delay(150);
        }
        throw new Error(`Timed out waiting for: ${label}`);
    };
    const centerOf = (selector, label) =>
        evaluate(
            `(() => {
                const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((candidate) => ${label === undefined ? 'true' : `candidate.textContent.includes(${JSON.stringify(label)})`});
                if (!el) return null;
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

    // The data folder is the one Electron names after the product, under the config folder.
    const { productName } = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8'));
    const expected = join(configHome, productName);
    const connection = await evaluate('window.htp.bootstrap()');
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
        throw new Error(`The data folder is not the one named after the product: ${JSON.stringify(facts)}`);
    }
    if (readdirSync(configHome).some((name) => name !== productName)) {
        throw new Error(`The app made a data folder of another name: ${JSON.stringify(facts.folders)}`);
    }
    console.log(`✓ the data folder is the one named after the product, "${productName}"`);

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
        await type(needle);
        await delay(400);
        const rows = await menuRows();
        if (choose) {
            await click('.htp-menu--floating [role=menuitem]');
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

    // A chat without a project runs on the default model.
    await evaluate("document.querySelector('.htp-composer__input').focus()");
    await type('hello without a project');
    await press('Enter', 'Enter', 13);
    await waitFor('the reply', async () => (await text()).includes('you said: hello without a project'));
    console.log('✓ a chat without a project gets a reply');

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

    socket.close();
    finish();
} catch (error) {
    finish(error instanceof Error ? error : new Error(String(error)));
}
