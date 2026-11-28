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
    const workspaceLoads = [];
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
    await searchModels('.htp-composer', 'openai/gpt-5', { choose: 'gpt-5' });
    await click(reasoningPicker, 'Default');
    const efforts = await menuRows();
    if (efforts.join() !== 'Default,Minimal,Low,Medium,High') {
        throw new Error(`The reasoning picker should show the levels GPT-5 accepts: ${JSON.stringify(efforts)}`);
    }
    await click('.htp-menu--floating [role=menuitem]', 'Minimal');
    await waitFor('the draft reasoning effort to update', () => centerOf(reasoningPicker, 'Minimal'));
    await searchModels('.htp-composer', 'scripted', { choose: true });
    if (await centerOf(reasoningPicker)) {
        throw new Error('The scripted model should not show a reasoning effort picker.');
    }
    console.log('✓ the reasoning picker shows the selected model’s supported levels');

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

    // A chat without a project runs on the default model.
    await evaluate("document.querySelector('.htp-composer__input').focus()");
    await type('hello without a project');
    await press('Enter', 'Enter', 13);
    await waitFor('the reply', async () => (await text()).includes('you said: hello without a project'));
    console.log('✓ a chat without a project gets a reply');

    const liveQuestion = 'Can you keep my question visible? [mock:slow]';
    await waitFor('the first reply to finish', () => centerOf('.htp-composer .htp-send', 'Send'));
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
    await click('.htp-composer .htp-send', 'Stop');
    await waitFor('the slow reply to stop', () => centerOf('.htp-composer .htp-send', 'Send'));
    console.log('✓ both questions stay visible exactly once while the second reply streams');

    await searchModels('.htp-composer', 'openai/gpt-5', { choose: 'gpt-5' });
    await click(reasoningPicker, 'Default');
    await click('.htp-menu--floating [role=menuitem]', 'Medium');
    await waitFor('the live reasoning effort to update', () => centerOf(reasoningPicker, 'Medium'));
    await click(reasoningPicker, 'Medium');
    await click('.htp-menu--floating [role=menuitem]', 'Default');
    await waitFor('the live reasoning effort to reset', () => centerOf(reasoningPicker, 'Default'));
    await searchModels('.htp-composer', 'scripted', { choose: true });
    await waitFor(
        'the reasoning picker to hide after switching models',
        async () => !(await centerOf(reasoningPicker)),
    );
    console.log('✓ a live chat can set and reset reasoning effort');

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

    await click('.htp-destination', 'Customizations');
    await click('.htp-view .cyber-dropdown__trigger', 'New');
    await click('.htp-menu--floating [role=menuitem]', 'Custom agent');
    await waitFor('the new custom agent name field', () => centerOf('.htp-dialog input'));
    await type('save-shortcut');
    await press('Enter', 'Enter', 13);
    const agentFile = join(copilotHome, 'agents', 'save-shortcut.agent.md');
    await waitFor('the new agent file', () => existsSync(agentFile));
    await waitFor('the new agent in Monaco', () => centerOf('.htp-file .monaco-editor .view-lines', 'Describe'));
    const template = readFileSync(agentFile, 'utf8');
    const edit = 'Keep replies concise.';
    const saveModifier = process.platform === 'darwin' ? 4 : 2;
    await click('.htp-file .monaco-editor .view-lines', 'Describe');
    await press('End', 'End', 35, saveModifier);
    await type(edit);
    await waitFor('the edited agent to be marked unsaved', () => centerOf('.htp-file__dirty'));
    if (readFileSync(agentFile, 'utf8') !== template) {
        throw new Error('The agent file changed before pressing the save shortcut.');
    }
    await press('s', 'KeyS', 83, saveModifier);
    await waitFor(
        'the new agent edit to reach disk after the save shortcut',
        () => readFileSync(agentFile, 'utf8') === template + edit,
    );
    console.log('✓ the save shortcut writes edits to a newly created custom agent');

    await click('.htp-destination', 'Settings');
    const fallbackInput = '[aria-label="Fallback context window"]';
    const thresholdInput = '[aria-label="Compaction threshold percentage"]';
    const enterNumber = async (selector, value) => {
        await evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'center' })`);
        await click(selector);
        await press('a', 'KeyA', 65, saveModifier);
        await type(value);
        await press('Enter', 'Enter', 13);
    };
    const persistedSettings = async () =>
        (
            await fetch(`${connection.serverUrl}/htp/settings`, {
                headers: { Authorization: `Bearer ${connection.token}` },
            })
        ).json();
    await enterNumber(fallbackInput, '16000');
    await waitFor(
        'the new fallback context to be saved',
        async () => (await persistedSettings()).compactionContextTokens === 16_000,
    );
    await enterNumber(thresholdInput, '65');
    await waitFor(
        'the new compaction threshold to be saved',
        async () => (await persistedSettings()).compactionThresholdPercent === 65,
    );
    const compaction = `.htp-settings__section:has(${thresholdInput})`;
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

    socket.close();
    finish();
} catch (error) {
    finish(error instanceof Error ? error : new Error(String(error)));
}
