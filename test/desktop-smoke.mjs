// Drives the real Electron shell through the DevTools protocol and checks the renderer end to end.
// The agent runtime runs with its scripted model, so the flow is deterministic and needs no API key.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmdirSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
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
const cleanupProfile = () => rmSync(profile, { recursive: true, force: true });

// Only chooses a local debugging port for this test profile.
// eslint-disable-next-line sonarjs/pseudo-random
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

// Workspace hooks for the trust check and the Hooks table, written into the project for the duration of the test:
// one that is well formed, and one a hook file cannot be read from.
const smokeHooks = join(projectRoot, '.github', 'hooks');
const smokeHook = join(smokeHooks, 'htp-smoke.json');
const smokeHookFiles = [smokeHook, join(smokeHooks, 'htp-smoke-broken.json')];
const removeSmokeHooks = () => {
    for (const file of smokeHookFiles) {
        rmSync(file, { force: true });
    }

    try {
        rmdirSync(smokeHooks);
    } catch {
        // The folder is not empty, so it is the project's own, or it is already gone.
    }
};

removeSmokeHooks();
let workspaceHooksWritten = false;

if (existsSync(smokeHooks)) {
    console.warn('The project has its own .github/hooks: the Hooks table check is skipped.');
} else {
    mkdirSync(smokeHooks, { recursive: true });
    writeFileSync(
        smokeHook,
        `${JSON.stringify({ version: 1, hooks: { sessionEnd: [{ command: 'true' }] } }, null, 4)}\n`,
    );
    writeFileSync(smokeHookFiles[1], '{ "version": 2, "hooks": {} }\n');
    workspaceHooksWritten = true;
}

// A file with a type error, placed in the workspace for the language-server check and removed again.
const smokeFile = join(projectRoot, '__htp_smoke_lsp__.ts');
/** Made through the Files context menu; removed again afterwards. */
const panelFile = join(projectRoot, '__htp_smoke_panel__.txt');
rmSync(smokeFile, { force: true });
rmSync(panelFile, { force: true });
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
// Two agents for the nesting check, written into the project for the duration of that step and removed again: one
// that may start the other.
const smokeAgents = join(projectRoot, '.github', 'agents');
const smokeAgentFiles = [
    join(smokeAgents, 'htp-smoke-reviewer.agent.md'),
    join(smokeAgents, 'htp-smoke-delegator.agent.md'),
];
const removeSmokeAgents = () => {
    for (const file of smokeAgentFiles) {
        rmSync(file, { force: true });
    }
};

removeSmokeAgents();
// The files the `New` menu of Customizations makes, with a name of the test's own; removed again afterwards.
const createdName = 'smoke-made';
const globalSkill = join(profile, 'skills', createdName, 'SKILL.md');
const createdCustomizations = [
    join(projectRoot, '.htp', 'instructions', `${createdName}.instructions.md`),
    join(projectRoot, '.htp', 'skills', createdName, 'SKILL.md'),
    join(projectRoot, '.htp', 'agents', `${createdName}.agent.md`),
    join(projectRoot, '.htp', 'hooks', `${createdName}.json`),
];
const removeCreatedCustomizations = () => {
    for (const file of createdCustomizations) {
        rmSync(file, { force: true });
    }

    // The folders of the project are left as they were; only empty ones of the test's go.
    for (const folder of [
        join(projectRoot, '.htp', 'skills', createdName),
        join(projectRoot, '.htp', 'skills'),
        join(projectRoot, '.htp', 'instructions'),
        join(projectRoot, '.htp', 'agents'),
        join(projectRoot, '.htp', 'hooks'),
        join(projectRoot, '.htp'),
    ]) {
        try {
            rmdirSync(folder);
        } catch {
            // It is not empty, so it holds something else and stays.
        }
    }
};

removeCreatedCustomizations();
/** Files of fixed name that the `New` menu makes, which the step makes only where the project has none. */
const fixedCustomizations = [
    join(projectRoot, 'AGENTS.md'),
    join(projectRoot, '.mcp.json'),
    join(projectRoot, '.htp', 'lsp.json'),
];
const madeFixedCustomizations = new Set();
/** Removes what the step made of those, and nothing the project had. Safe to call more than once. */
const removeFixedCustomizations = () => {
    for (const file of madeFixedCustomizations) {
        rmSync(file, { force: true });
    }

    try {
        rmdirSync(join(projectRoot, '.htp'));
    } catch {
        // It is not empty, so it holds something else and stays.
    }
};
/** Removes everything the test writes into the project itself. Safe to call more than once. */
const cleanupProject = () => {
    removeFixedCustomizations();
    rmSync(smokeFile, { force: true });
    rmSync(panelFile, { force: true });
    removeSmokeMcp();
    removeMockNote();
    removeSmokePlan();
    removeSmokeAgents();
    removeSmokeHooks();
    removeCreatedCustomizations();
};
const child = spawn(require('electron'), ['.', `--remote-debugging-port=${debugPort}`, '.'], {
    cwd: projectRoot,
    env: {
        ...process.env,
        HTP_USER_DATA_DIR: profile,
        HTP_MOCK_MODEL: '1',
        HTP_TEST_PROVIDER_CATALOG: '1',
        MASTRA_OFFLINE: '1',
        OLLAMA_HOST: 'http://127.0.0.1:1',
        HTP_OFFSCREEN: '1',
        COPILOT_HOME: copilotHome,
        ...(process.platform === 'win32' ? {} : { SHELL: '/bin/sh', ENV: '' }),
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
    // The app goes first. Removed while it still runs, a file that is open in a tab is asked for once more before
    // the window is gone, and its being missing counts as a problem of the renderer.
    child.kill('SIGTERM');
    await delay(1500);

    if (child.exitCode === null) {
        child.kill('SIGKILL');
    }

    cleanupProject();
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
    const text = async () => ((await evaluate('document.body?.innerText')) ?? '').toLowerCase();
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
        const composerFacts = await evaluate(`Array.from(document.querySelectorAll('.htp-composer')).map((composer) => {
            const input = composer.querySelector('.htp-composer__input');
            const send = composer.querySelector('.htp-send');
            return { className: composer.className, visible: composer.getBoundingClientRect().height > 0,
                value: input?.value, disabled: input?.disabled, focused: document.activeElement === input, sendDisabled: send?.disabled };
        })`);

        throw new Error(
            `Timed out waiting for: ${label}\nComposers: ${JSON.stringify(composerFacts)}\nPage text: ${(await text()).slice(0, 1200)}\nProblems: ${problems.join('\n')}`,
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
    /** The dialog on screen: its title, the value of its field, whether the field has the keyboard, its buttons. */
    const dialogFacts = () =>
        evaluate(
            `(() => {
                const box = document.querySelector('.htp-dialog__box');
                if (!box) return null;
                const input = box.querySelector('input');
                const buttons = [...box.querySelectorAll('.cyber-modal__footer button')];
                const selected = input ? input.value.slice(input.selectionStart, input.selectionEnd) : null;
                return {
                    role: box.getAttribute('role'),
                    title: box.querySelector('.htp-dialog__title')?.innerText,
                    message: box.querySelector('.htp-dialog__message')?.innerText ?? null,
                    value: input?.value ?? null,
                    selected,
                    focus: document.activeElement === input ? 'input' : document.activeElement === buttons.at(-1) ? 'confirm' : document.activeElement === buttons[0] ? 'cancel' : 'other',
                    buttons: buttons.map((button) => button.innerText),
                    confirmDisabled: buttons.at(-1)?.disabled ?? null,
                };
            })()`,
        );
    const dialogIsClosed = () => evaluate("!document.querySelector('.htp-dialog__box')");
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
    /** Centre and edges of the first element matching `selector`, or `null` when there is none. */
    const placeOf = (selector) =>
        evaluate(
            `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
        );
    /** The open menu: where it is, whether it is inside the window, and whether a pointer reaches its first row. */
    const menuFacts = () =>
        evaluate(
            `(() => {
                const menu = document.querySelector('.htp-menu--floating');
                if (!menu) return null;
                const r = menu.getBoundingClientRect();
                const first = menu.querySelector('[role=menuitem]');
                const fr = first?.getBoundingClientRect();
                const last = [...menu.querySelectorAll('[role=menuitem]')].at(-1);
                const lr = last?.getBoundingClientRect();
                const hit = fr ? document.elementFromPoint(fr.x + fr.width / 2, fr.y + fr.height / 2) : null;
                const hitLast = lr ? document.elementFromPoint(lr.x + lr.width / 2, lr.y + lr.height / 2) : null;
                return {
                    top: r.top,
                    bottom: r.bottom,
                    left: r.left,
                    right: r.right,
                    inside: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth,
                    firstRowReachable: Boolean(first) && (hit === first || first.contains(hit)),
                    lastRowReachable: Boolean(last) && (hitLast === last || last.contains(hitLast)),
                    scrolls: menu.scrollHeight > menu.clientHeight + 1,
                    scrollTop: menu.scrollTop,
                };
            })()`,
        );
    /** Opens a menu the way a user does, with a pointer click on its trigger, and waits for it. */
    const openMenu = async (triggerSelector) => {
        const trigger = await placeOf(triggerSelector);

        if (!trigger) {
            throw new Error(`No trigger for ${triggerSelector}`);
        }

        await clickAt(trigger.x, trigger.y);
        const menu = await waitFor(
            `the menu of ${triggerSelector} to open in a layer of its own`,
            async () => (await menuFacts()) ?? false,
            5000,
        );

        return { trigger, menu };
    };
    const menuIsClosed = () => evaluate("!document.querySelector('.htp-menu--floating')");
    /** Clicks the first element matching a CSS selector whose text includes `contains`. */
    const click = (selector, contains) => {
        const selectorJson = JSON.stringify(selector);
        const predicate = contains === undefined ? 'true' : `e.textContent.includes(${JSON.stringify(contains)})`;

        return evaluate(
            `(() => { const el = [...document.querySelectorAll(${selectorJson})].find((e) => ${predicate}); if (!el) return false; el.click(); return true; })()`,
        );
    };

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

    const quickChatButton = '[aria-label="New session without a workspace"]';
    await waitFor('the Chats group to offer a new session before any chats exist', () =>
        evaluate(`Boolean(document.querySelector('${quickChatButton}'))`),
    );
    const workspaceHeaderHighlighted = await evaluate(`(() => {
        const workspaceHeader = document.querySelector('[aria-label="New session in this workspace"]').parentElement;
        const chatsHeader = document.querySelector('${quickChatButton}').parentElement;
        return getComputedStyle(workspaceHeader).backgroundColor !== getComputedStyle(chatsHeader).backgroundColor;
    })()`);

    if (!workspaceHeaderHighlighted) {
        throw new Error('Workspace headers are not visually distinguished from the Chats group');
    }

    const quickChatCount = () =>
        evaluate(
            `document.querySelector('${quickChatButton}').closest('section').querySelectorAll('[role="treeitem"]').length`,
        );
    const quickChatSelected = () =>
        evaluate(
            `document.querySelector('${quickChatButton}').closest('section').querySelector('[role="treeitem"]')?.getAttribute('aria-selected') === 'true'`,
        );
    const initialQuickChats = await quickChatCount();
    await click(quickChatButton);
    await waitFor(
        'the first workspace-free chat to be selected',
        async () => (await quickChatCount()) === initialQuickChats + 1 && (await quickChatSelected()),
    );
    await click(quickChatButton);
    await waitFor(
        'a second workspace-free chat to be selected',
        async () => (await quickChatCount()) === initialQuickChats + 2 && (await quickChatSelected()),
    );
    await click('.htp-new-session');
    await waitFor('the workspace welcome screen to return', async () => (await text()).includes("what's the move"));
    console.log('✓ the Chats group starts additional workspace-free sessions even with a workspace open');

    // A button shows its label: cybercore gives it the accent, or a dark label on the accent when it is filled. A
    // rule of the app once took that colour from every button, and Send and Create looked blank.
    const labelColours = JSON.parse(
        await evaluate(`(() => {
            const luminance = (color) => color.match(/[\\d.]+/g).slice(0, 3).map(Number).map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
            const contrast = (first, second) => { const [hi, lo] = [luminance(first), luminance(second)].sort((a, b) => b - a); return (hi + 0.05) / (lo + 0.05); };
            const cssColor = (name) => { const probe = document.createElement('span'); probe.style.color = name; document.body.append(probe); const color = getComputedStyle(probe).color; probe.remove(); return color; };
            const make = (className) => { const button = document.createElement('button'); button.type = 'button'; button.className = className; button.textContent = 'label'; document.body.append(button); return button; };
            const filled = make('cyber-btn cyber-btn--sm cyber-btn--filled');
            const outlined = make('cyber-btn cyber-btn--sm');
            const facts = {
                filledOnAccent: contrast(getComputedStyle(filled).color, cssColor(getComputedStyle(filled).getPropertyValue('--btn-color'))),
                accentOnPage: contrast(cssColor(getComputedStyle(outlined).getPropertyValue('--btn-color')), cssColor(getComputedStyle(document.querySelector('.htp-root') ?? document.body).backgroundColor)),
                outlinedKeepsAccent: getComputedStyle(outlined).color === cssColor(getComputedStyle(outlined).getPropertyValue('--btn-color')),
            };
            filled.remove();
            outlined.remove();
            return JSON.stringify(facts);
        })()`),
    );

    if (!(labelColours.filledOnAccent >= 4.5 && labelColours.outlinedKeepsAccent && labelColours.accentOnPage >= 4.5)) {
        throw new Error(`A button does not show its label: ${JSON.stringify(labelColours)}`);
    }

    console.log('✓ buttons show their labels: a filled one on its accent, an outlined one in the accent');

    const newSessionPoint = await placeOf('.htp-new-session');
    if (!newSessionPoint) throw new Error('The New session button is missing from the sidebar.');
    await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: newSessionPoint.x, y: newSessionPoint.y });
    const newSessionHoverContrast = await evaluate(`(() => {
        const button = document.querySelector('.htp-new-session');
        const luminance = (color) => color.match(/[\\d.]+/g).slice(0, 3).map(Number).map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
        const foreground = getComputedStyle(button).color;
        const background = getComputedStyle(button, '::before').backgroundColor;
        const [hi, lo] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
        return { hovered: button.matches(':hover'), ratio: (hi + 0.05) / (lo + 0.05), foreground, background };
    })()`);

    if (!newSessionHoverContrast.hovered || newSessionHoverContrast.ratio < 4.5) {
        throw new Error(`New session is unreadable on hover: ${JSON.stringify(newSessionHoverContrast)}`);
    }

    console.log('✓ the New session label remains readable on hover');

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

    if (workspaceHooksWritten && !/1 hook defined in this folder/.test(reasons)) {
        throw new Error(`The trust prompt does not name the hooks of the folder: ${reasons}`);
    }

    await click('.htp-destination', 'Customizations');
    const customizationTabs = () =>
        evaluate('Boolean(document.querySelector(\'[aria-label="Customization types"] [role="tab"]\'))');

    await waitFor('the customizations view', customizationTabs);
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
    const lspCount = await evaluate(`(() => {
        const activeTab = document.querySelector('.htp-sections [role="tab"][aria-selected="true"]');
        return {
            badge: activeTab?.querySelector('.cyber-tab__badge')?.textContent,
            rows: document.querySelectorAll('.htp-view__body > table > tbody > tr').length,
        };
    })()`);

    if (lspCount.rows === 0 || lspCount.badge !== String(lspCount.rows)) {
        throw new Error(`Language server count should match the table rows: ${JSON.stringify(lspCount)}`);
    }

    console.log('✓ language servers table lists the bundled TypeScript server and the badge counts all rows');
    // The row of the workspace hook, as the text of its cells without the space between them.
    const hookRow = async () => (await rowText('htp-smoke.json')).replace(/\s+/g, '').toLowerCase();

    if (workspaceHooksWritten) {
        await click('[role=tab]', 'Hooks');
        await waitFor(
            'the workspace hook in the table, waiting for trust',
            async () => (/sessionend/.test(await hookRow()) && /waitingfortrust/.test(await hookRow()) ? true : false),
            10000,
        );
        // What was wrong with a hook file is listed under the table, with the file and the reason.
        const problems = await evaluate(
            "[...document.querySelectorAll('.htp-view__body li')].map((item) => item.textContent).join('\\n')",
        );

        if (!/htp-smoke-broken\.json.*?"version" must be 1/.test(problems)) {
            throw new Error(`The hook file that cannot be read is not reported: ${problems}`);
        }

        await shot('01c-hooks');
        console.log('✓ hooks table: a workspace hook waits for trust, and a file that cannot be read says why');
    }

    // The Tools tab lists what each mode is given, taken from the agent rather than from a list of its own. The
    // scripted model is the only one here, and it is enough for the tab to list.
    await click('[role=tab]', 'Tools');
    /** Facts about the row of a tool: its text without spaces, and whether the mode leaves it out. */
    const toolRow = async (name) =>
        evaluate(
            `[...document.querySelectorAll('table tr')]
                .filter((row) => !row.querySelector('th'))
                .map((row) => ({ text: row.textContent.replace(/\\s+/g, ''), excluded: row.classList.contains('htp-tools__excluded') }))
                .find((row) => row.text.startsWith(${JSON.stringify(name)})) ?? null`,
        );

    await waitFor(
        'the tools of Agent mode in the table',
        async () => {
            const row = await toolRow('execute_command');

            return row && !row.excluded ? row : false;
        },
        20000,
    );
    const runCommands = await toolRow('execute_command');

    if (!/workspace/i.test(runCommands.text) || !/runscommands/i.test(runCommands.text)) {
        throw new Error(`Agent mode should be able to run commands: ${JSON.stringify(runCommands)}`);
    }

    if ((await toolRow('view'))?.excluded !== false) {
        throw new Error('Agent mode should be able to read files');
    }

    const modes = await evaluate(
        `[...document.querySelectorAll('#htp-tools-mode option')].map((option) => option.value).join(',')`,
    );

    if (!/^build,ask,plan,review(,|$)/.test(modes)) {
        throw new Error(`The mode filter does not list the modes: ${modes}`);
    }

    await evaluate(
        `(() => { const select = document.querySelector('#htp-tools-mode'); select.value = 'ask'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`,
    );
    await waitFor(
        'Ask mode to leave the command tool out',
        async () => {
            const row = await toolRow('execute_command');

            return row?.excluded === true ? row : false;
        },
        10000,
    );

    if ((await toolRow('view'))?.excluded !== false) {
        throw new Error('Ask mode should still be able to read files');
    }

    await shot('01d-tools');
    console.log('✓ tools table: a filter by mode, and the tools a mode leaves out are marked as such');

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

        if (workspaceHooksWritten) {
            await click('[role=tab]', 'Hooks');
            await waitFor(
                'the workspace hook to run once the folder is trusted',
                async () => (/runs/.test(await hookRow()) && !/waiting/.test(await hookRow()) ? true : false),
                10000,
            );
            console.log('✓ trusting the workspace lets its hooks run');
        }
    }

    // Back to the conversation, which is the first tab.
    await evaluate("document.querySelector('.htp-tabs > button.htp-tab')?.click()");

    // A menu of the prompt box is drawn in a layer of its own. The box used to cut it off, and so did the edge of the
    // window. Here the box is in the middle of the window, so a model menu that fits under its picker opens there.
    // A checkout with provider keys in its `.env` lists their models as well, once the workspace is trusted above:
    // that menu is taller than the room under the picker and opens over it, as it should. So the search of the menu,
    // which has the keyboard from the start, narrows the list to the scripted model first.
    const welcomePicker = await openMenu('.htp-composer--welcome .htp-model-picker .cyber-dropdown__trigger');
    welcomePicker.menu = await waitFor('the workspace draft model catalog and its reachable first option', async () => {
        const menu = await menuFacts();

        return menu?.firstRowReachable ? menu : false;
    });

    if (!(welcomePicker.menu.inside && welcomePicker.menu.firstRowReachable)) {
        throw new Error(`The model menu is not shown where it can be pointed at: ${JSON.stringify(welcomePicker)}`);
    }

    await type('scripted');
    const under = await waitFor(
        'the narrowed model menu under its picker',
        async () => {
            const menu = await menuFacts();

            // Filtering changes intrinsic width before the placement frame
            // realigns this end-aligned menu. Wait for both axes before clicking.
            return menu &&
                menu.top >= welcomePicker.trigger.bottom &&
                menu.top <= welcomePicker.trigger.bottom + 12 &&
                Math.abs(menu.right - welcomePicker.trigger.right) < 1 &&
                menu.firstRowReachable
                ? menu
                : false;
        },
        5000,
    );

    if (!(under.inside && under.firstRowReachable)) {
        throw new Error(`The model menu is not inside the window where it can be pointed at: ${JSON.stringify(under)}`);
    }

    await shot('02a-model-picker');
    const row = await placeOf('.htp-menu--floating [role=menuitem]');
    await clickAt(row.x, row.y);
    await waitFor('the model menu to close after a choice', menuIsClosed, 5000);
    await waitFor(
        'the selected model to appear after saving the draft selection',
        async () => {
            const label = await evaluate(
                "document.querySelector('.htp-composer--welcome .htp-model-picker .cyber-dropdown__trigger')?.innerText",
            );

            return /scripted/i.test(label ?? '') ? label : false;
        },
        5000,
    );
    console.log('✓ on the welcome screen the model menu opens under its picker, and a click on a row chooses it');

    await waitFor('the composer to accept input after saving the draft model', () =>
        evaluate("Boolean(document.querySelector('.htp-composer--welcome .htp-composer__input:not(:disabled)'))"),
    );
    await evaluate("document.querySelector('.htp-composer--welcome .htp-composer__input').focus()");
    await type('List the root files [mock:files]');
    await waitFor('the opening message to be ready to send after model selection', () =>
        evaluate(`(() => {
            const composer = document.querySelector('.htp-composer--welcome');
            const input = composer?.querySelector('.htp-composer__input');
            const send = composer?.querySelector('.htp-send');
            return input?.value === 'List the root files [mock:files]' && send && !send.disabled;
        })()`),
    );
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

    // Copy the full stored thread ID, not the shortened header label or the session title.
    const storedSessionId = await evaluate(`(async () => {
        const { serverUrl, token } = await window.htp.bootstrap();
        const response = await fetch(serverUrl + '/htp/sessions?workspace=' + encodeURIComponent(${JSON.stringify(projectRoot)}), {
            headers: { Authorization: 'Bearer ' + token },
        });
        const sessions = await response.json();
        return sessions.find((session) => session.title === 'List the root files [mock:files]')?.id;
    })()`);

    if (!storedSessionId) {
        throw new Error('The first conversation has no stored session ID');
    }

    await command('Browser.grantPermissions', { permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
    await click('.htp-chat__header [aria-label="Copy session ID"]');
    await waitFor('the session ID copy confirmation', async () => (await text()).includes('session id copied'));
    const copiedSessionId = await evaluate('navigator.clipboard.readText()');

    if (copiedSessionId !== storedSessionId) {
        throw new Error(`Copied session ID ${copiedSessionId} does not match stored thread ${storedSessionId}`);
    }

    console.log('✓ the chat header copies the full session ID used by Mastra storage');

    // In a session the prompt box is at the bottom of the window, with no room under the picker: its menu opens over it.
    // The text can finish streaming before the run has ended; selecting a model is deliberately locked until idle.
    await waitFor('the session model picker to become enabled after the first run', () =>
        evaluate("Boolean(document.querySelector('.htp-model-picker .cyber-dropdown__trigger:enabled'))"),
    );
    await waitFor('estimated context window usage', () =>
        evaluate("document.querySelector('.htp-context-usage')?.textContent.includes('Retained context ~')"),
    );
    await evaluate("document.querySelector('.htp-composer__input').focus()");
    await type('/context');
    await press('Enter', 'Enter', 13);
    const contextJson = await waitFor('the retained-context inspector', () =>
        evaluate("document.querySelector('.htp-dialog__message--code')?.textContent"),
    );
    const contextSnapshot = JSON.parse(contextJson);

    if (
        contextSnapshot.scope !== 'memory' ||
        contextSnapshot.usage.estimatedTokens <= 0 ||
        contextSnapshot.usage.contextWindowTokens !== 32768 ||
        contextSnapshot.usage.limitSource !== 'fallback' ||
        !JSON.stringify(contextSnapshot.messages).includes('List the root files [mock:files]') ||
        !contextSnapshot.limitations.join(' ').includes('instructions')
    ) {
        throw new Error(
            `The context inspector did not report the current stored memory: ${contextJson.slice(0, 1000)}`,
        );
    }

    await shot('03-context-inspector');
    await click('.htp-dialog button', 'Copy JSON');
    await waitFor('the context copy confirmation', async () => (await text()).includes('context copied as json'));
    const copiedContext = JSON.parse(await evaluate('navigator.clipboard.readText()'));

    if (copiedContext.capturedAt !== contextSnapshot.capturedAt || copiedContext.scope !== 'memory') {
        throw new Error('Copy JSON did not copy the context snapshot shown in the inspector');
    }

    console.log(
        '✓ context usage is estimated against the model window and /context inspects and copies retained memory',
    );
    const sessionPicker = await openMenu('.htp-model-picker .cyber-dropdown__trigger');
    const over = sessionPicker.menu;

    if (!(
        over.inside &&
        over.firstRowReachable &&
        over.bottom <= sessionPicker.trigger.top &&
        over.bottom >= sessionPicker.trigger.top - 12
    )) {
        throw new Error(
            `The model menu is not over its picker and inside the window: ${JSON.stringify(sessionPicker)}`,
        );
    }

    await shot('03a-model-picker');
    await press('Escape', 'Escape', 27);
    await waitFor('the model menu to close on Escape', menuIsClosed, 5000);

    if (
        !(await evaluate(
            "document.activeElement === document.querySelector('.htp-model-picker .cyber-dropdown__trigger')",
        ))
    ) {
        throw new Error('Closing the menu with Escape did not hand the keyboard back to its picker');
    }

    // The `/` commands belong to the prompt box as well, and are drawn over the input.
    await evaluate("document.querySelector('.htp-composer__input').focus()");
    await type('/');
    const commands = await waitFor(
        'the / commands',
        () =>
            evaluate(
                `(() => {
                    const list = document.querySelector('.htp-slash');
                    if (!list) return false;
                    const r = list.getBoundingClientRect();
                    const option = list.querySelector('[role=option]');
                    const or = option.getBoundingClientRect();
                    const hit = document.elementFromPoint(or.x + or.width / 2, or.y + or.height / 2);
                    return { inside: r.top >= 0 && r.bottom <= innerHeight, firstReachable: hit === option || option.contains(hit) };
                })()`,
            ),
        5000,
    );

    if (!(commands.inside && commands.firstReachable)) {
        throw new Error(`The / commands are not shown where they can be pointed at: ${JSON.stringify(commands)}`);
    }

    await shot('03b-slash-commands');
    await press('Backspace', 'Backspace', 8);
    await waitFor('the / commands to go away', () => evaluate("!document.querySelector('.htp-slash')"), 5000);
    console.log(
        '✓ in a session the model menu opens over its picker, Escape returns to it, and the / commands can be pointed at',
    );

    await waitFor('the session in the sidebar', () => evaluate("!!document.querySelector('.htp-session--active')"));
    const sandbox = JSON.parse(
        await evaluate('JSON.stringify({ node: typeof window.require, process: typeof window.process })'),
    );

    if (sandbox.node !== 'undefined' || sandbox.process !== 'undefined') {
        throw new Error('Node.js is exposed to the renderer');
    }

    console.log('✓ renderer is sandboxed');

    // The same dialog where a name or a decision is asked elsewhere: renaming and deleting a session, and a new file
    // in the Files panel. Each of them did nothing at all while the window asked the browser, which has no dialog.
    const sessionRow = '.htp-session--active';
    const sessionTitle = () =>
        evaluate(`document.querySelector('${sessionRow}')?.innerText.replace(/\\s+/g, ' ').trim()`);
    const openSessionMenu = async () => {
        await click(`${sessionRow} .cyber-dropdown__trigger`);
        await waitFor('the menu of the session', () =>
            evaluate("!!document.querySelector('.htp-menu--floating [role=menuitem]')"),
        );
    };

    await openSessionMenu();
    await click('.htp-menu--floating [role=menuitem]', 'Rename');
    const renameDialog = await waitFor('the dialog that renames the session', dialogFacts);

    if (!(
        renameDialog.role === 'dialog' &&
        renameDialog.value === renameDialog.selected &&
        renameDialog.value?.includes('List the root files') &&
        renameDialog.focus === 'input' &&
        renameDialog.buttons.join() === 'CANCEL,RENAME'
    )) {
        throw new Error(`The rename dialog is not as it should be: ${JSON.stringify(renameDialog)}`);
    }

    await shot('03d-rename-dialog');
    await type('Renamed in a dialog');
    await press('Enter', 'Enter', 13);
    await waitFor('the rename dialog to close', dialogIsClosed, 5000);
    await waitFor('the session to be renamed', async () =>
        (await sessionTitle()).includes('Renamed in a dialog') ? true : false,
    );
    await openSessionMenu();
    await click('.htp-menu--floating [role=menuitem]', 'Delete');
    const deleteDialog = await waitFor('the dialog that deletes the session', dialogFacts);

    if (!(
        deleteDialog.role === 'alertdialog' &&
        deleteDialog.focus === 'cancel' &&
        deleteDialog.message?.includes('Renamed in a dialog') &&
        deleteDialog.buttons.join() === 'CANCEL,DELETE'
    )) {
        throw new Error(`The delete dialog is not as it should be: ${JSON.stringify(deleteDialog)}`);
    }

    await shot('03e-delete-dialog');
    await press('Escape', 'Escape', 27);
    await waitFor('the delete dialog to close on Escape', dialogIsClosed, 5000);
    await delay(500);

    if (!(await sessionTitle())) {
        throw new Error('Escape in the delete dialog deleted the session');
    }

    console.log(
        '✓ renaming a session asks in a dialog of the window, and deleting asks before it; Escape keeps the session',
    );

    // While the agent works, Escape closes a menu or the `/` commands and does nothing more: what it closed took the
    // key. It stops the agent only when nothing nearer took it, and only for the conversation that is on screen. The
    // scripted reply stays active until it is aborted.
    const agentWorks = () =>
        evaluate(
            // While the agent works the composer shows a Steer button first and a Stop button second.
            "(() => { const send = [...document.querySelectorAll('.htp-send')]; return Boolean(send.some((button) => /stop/i.test(button.innerText))); })()",
        );
    const slowPrompt = 'Keep going [mock:until-abort]';
    const visibleWelcome = '.htp-main__pane:not([hidden]) .htp-composer--welcome';
    await click('.htp-new-session');
    await waitFor('the visible welcome composer to accept a slow reply', () =>
        evaluate(`Boolean(document.querySelector('${visibleWelcome} .htp-composer__input:not(:disabled)'))`),
    );
    await evaluate(`document.querySelector('${visibleWelcome} .htp-composer__input').focus()`);
    await type(slowPrompt);
    await waitFor('the slow prompt to be ready to send', () =>
        evaluate(`document.querySelector('${visibleWelcome} textarea')?.value === ${JSON.stringify(slowPrompt)}
            && Boolean(document.querySelector('${visibleWelcome} .htp-send:enabled'))`),
    );
    await press('Enter', 'Enter', 13);
    const runtimeGet = (path) =>
        evaluate(`(async () => {
            const { serverUrl, token } = await window.htp.bootstrap();
            const response = await fetch(serverUrl + ${JSON.stringify(path)}, { headers: { Authorization: 'Bearer ' + token } });
            if (!response.ok) throw new Error('Runtime request failed: ' + response.status);
            return response.json();
        })()`);
    // Stop can also render while the opening request is still submitting. Wait for the new thread's native run.
    const slowThread = await waitFor('the slow thread to start running on the runtime', async () =>
        (await runtimeGet('/htp/sessions?all=1')).find(
            ({ title, status }) => title === slowPrompt && status === 'running',
        ),
    );
    const conversation = `[...document.querySelectorAll('.htp-chat')].find((pane) =>
        pane.querySelector('.htp-session-id')?.title.includes(${JSON.stringify(slowThread.id)}))`;
    const slowAgentWorks = () =>
        evaluate(`Boolean(${conversation}?.querySelector('button[title="Stop the agent (Esc)"]'))`);
    const slowWorkspaceQuery = slowThread.workspacePath
        ? `?workspace=${encodeURIComponent(slowThread.workspacePath)}`
        : '';
    const slowRunStatus = () =>
        runtimeGet(`/htp/sessions/${encodeURIComponent(slowThread.id)}/run-status${slowWorkspaceQuery}`);
    const slowStartedAt = Date.now();
    /** Presses Escape for something that is open, and checks that the agent is still working afterwards. */
    const escapeKeepsAgent = async (label, open) => {
        await open();

        if (!(await slowAgentWorks())) {
            throw new Error(`The agent stopped working before Escape for ${label}`);
        }

        await press('Escape', 'Escape', 27);
        await waitFor(`${label} to close`, () =>
            evaluate("!document.querySelector('.htp-menu--floating') && !document.querySelector('.htp-slash')"),
        );
        await delay(900);

        if (!(await slowAgentWorks())) {
            const transcript = await evaluate(
                `${conversation}?.querySelector('.htp-transcript__inner')?.innerText.slice(-500) ?? ''`,
            );

            throw new Error(
                `Escape for ${label} stopped the agent as well after ${Date.now() - slowStartedAt} ms: ${transcript}`,
            );
        }
    };

    // A running turn locks the current model and mode. Permissions remain available, so their menu exercises the
    // same dropdown Escape handling and must not stop the run.
    await waitFor('the active conversation model and mode selectors to be locked', async () => {
        return evaluate(`(() => {
            const pane = ${conversation};
            if (!pane?.checkVisibility()) return false;
            const composer = pane.querySelector('.htp-composer');
            const mode = [...(composer?.querySelectorAll('.htp-composer__context .cyber-dropdown__trigger') ?? [])]
                .find((button) => button.querySelector('.htp-truncate')?.textContent === 'Agent');
            const model = composer?.querySelector('.htp-model-picker .cyber-dropdown__trigger');
            return Boolean(mode?.disabled && model?.disabled && composer?.querySelector('button[title="Stop the agent (Esc)"]'));
        })()`);
    });
    await escapeKeepsAgent('the menu of the permission picker', async () => {
        await evaluate(`[...(${conversation}?.querySelectorAll('.htp-composer__context .cyber-dropdown__trigger') ?? [])]
            .find((button) => button.textContent.includes('Manual permissions'))?.click()`);
        await waitFor('the menu of the permission picker', () =>
            evaluate("!!document.querySelector('.htp-menu--floating')"),
        );
    });
    await escapeKeepsAgent('the / commands', async () => {
        await evaluate(`${conversation}.querySelector('.htp-composer__input').focus()`);
        await type('/');
        await waitFor('the / commands', () => evaluate("!!document.querySelector('.htp-slash')"));
    });
    await press('Backspace', 'Backspace', 8);
    await waitFor('the / commands to go away', () => evaluate("!document.querySelector('.htp-slash')"), 5000);
    // A conversation that is not on screen is not stopped from somewhere else.
    await click('.htp-destination', 'Automations');
    await waitFor(
        'the conversation to leave the screen',
        () => evaluate(`Boolean(${conversation} && !${conversation}.checkVisibility())`),
        10000,
    );
    await press('Escape', 'Escape', 27);
    await delay(900);

    if (!(await slowAgentWorks())) {
        throw new Error('Escape on another page stopped the agent of a conversation that is not on screen');
    }

    await evaluate("document.querySelector('.htp-tabs > button.htp-tab').click()");
    await waitFor('the conversation back on screen', () => evaluate(`Boolean(${conversation}?.checkVisibility())`));

    if (!(await slowAgentWorks())) {
        throw new Error('The agent stopped working before Escape alone was pressed');
    }

    await evaluate(`${conversation}.querySelector('.htp-composer__input').focus()`);
    await press('Escape', 'Escape', 27);
    await waitFor(
        'Escape alone to cancel the slow run',
        async () => {
            const { current, stops } = await slowRunStatus();

            return (
                current?.state === 'stopped' &&
                stops.some(({ id, kind }) => id === current.id && kind === 'cancelled') &&
                !(await slowAgentWorks())
            );
        },
        10000,
    );
    console.log(
        '✓ while the agent works, Escape closes a menu or the / commands without stopping it, stops nothing from another page, and alone it stops the agent',
    );

    // A question from the agent renders as an interactive card; answering continues the run.
    await click('.htp-new-session');
    await waitFor('the welcome screen again', async () => (await text()).includes("what's the move"));
    await evaluate("document.querySelector('.htp-composer__input').focus()");
    await type('[mock:ask-slow]');
    await press('Enter', 'Enter', 13);
    await waitFor('the question card', () => evaluate("!!document.querySelector('.htp-interaction')"));
    const needsInput = () =>
        evaluate('Boolean(document.querySelector(\'.htp-sidebar [title="Sessions waiting for your input"]\'))');

    await waitFor('the sidebar badge to show an unanswered question', needsInput);
    await shot('04-question');
    await click('.htp-option', 'Magenta');
    await waitFor('the answer acknowledged', async () => (await text()).includes('you chose'));
    await waitFor(
        'the sidebar badge to clear while the answer is still streaming',
        async () => !(await needsInput()) && (await agentWorks()),
        5000,
    );
    await click('.htp-composer .htp-send', 'Stop');
    await waitFor('the resumed question turn to stop', async () => !(await agentWorks()));
    console.log('✓ answering a question clears the sidebar badge while the run continues');

    await click('.htp-new-session');
    await waitFor('a new chat for Explorer', async () => (await text()).includes("what's the move"));
    await evaluate("document.querySelector('.htp-composer__input').focus()");
    await type('[mock:builtin-explore-fork]');
    await press('Enter', 'Enter', 13);
    await waitFor(
        'Explorer to finish',
        async () => (await text()).includes('explorer returned:') && !(await agentWorks()),
    );
    const explorerCard = '.htp-subagent';
    const checkExplorerHistory = async () => {
        await waitFor('one completed Explorer card', () =>
            evaluate(`(() => {
                const cards = [...document.querySelectorAll('${explorerCard}')];
                return cards.length === 1 && cards[0].innerText.includes('Explorer') && /done/i.test(cards[0].innerText);
            })()`),
        );
        await click(`${explorerCard} .htp-collapsible__summary`);
        await waitFor('the saved Explorer task and result', () =>
            evaluate(`(() => {
                const content = document.querySelector('${explorerCard} .htp-collapsible__content')?.textContent;
                return content?.includes('[mock:tools]') && content.includes('search_content');
            })()`),
        );
    };

    await checkExplorerHistory();
    await waitFor('the readable Thinking block without an empty block', () =>
        evaluate(`(() => {
            const blocks = [...document.querySelectorAll('.htp-reasoning')];
            return blocks.length === 1 && blocks[0].innerText.includes('builtin-explore-fork');
        })()`),
    );
    await click('.htp-reasoning .htp-collapsible__summary');
    await waitFor('the expanded Thinking summary', () =>
        evaluate(
            "document.querySelector('.htp-reasoning .htp-collapsible__content')?.textContent.includes('call subagent first')",
        ),
    );
    const explorerSessionTitle = await evaluate(
        "document.querySelector('.htp-session--active .htp-session__title')?.textContent.trim()",
    );

    await click('.htp-new-session');
    await waitFor('the Explorer chat to close', async () => (await text()).includes("what's the move"));
    await click('.htp-session__title', explorerSessionTitle);
    await checkExplorerHistory();
    console.log('✓ Explorer remains in history and Thinking shows the available summary');

    // A subagent that starts a subagent in turn: both are shown in the conversation, and the answer of the second
    // reaches the main agent through the first.
    const ownNestingAgents = existsSync(smokeAgents)
        ? readdirSync(smokeAgents).filter((file) => /^(reviewer|delegator)\.agent\.md$/.test(file))
        : [];
    const madeAgentsFolder = !existsSync(smokeAgents);

    if (ownNestingAgents.length > 0) {
        console.warn('The project has an agent named reviewer or delegator: the nesting check is skipped.');
    } else {
        mkdirSync(smokeAgents, { recursive: true });
        writeFileSync(
            smokeAgentFiles[0],
            "---\nname: reviewer\ndescription: Reviews a change without editing it\ntools: ['read']\n---\nReport actionable findings.\n",
        );
        writeFileSync(
            smokeAgentFiles[1],
            "---\nname: delegator\ndescription: May start the reviewer, and nothing else\ntools: ['read', 'Agent(reviewer)']\n---\nDelegate the review.\n",
        );

        try {
            // A controller is not replaced while a run is going, and these agents need a new one.
            await waitFor('the run before the nesting to end', async () => !(await agentWorks()), 30000);
            await click('.htp-new-session');
            await waitFor('the welcome screen before nesting', async () => (await text()).includes("what's the move"));
            await evaluate("document.querySelector('.htp-composer__input').focus()");
            await type('[mock:nesting-run]');
            await press('Enter', 'Enter', 13);
            // A subagent's card is shown from its start until the run ends, so the cards are looked for while the
            // answer is still on its way.
            const subagentNames = async () =>
                evaluate(
                    "[...document.querySelectorAll('.htp-subagent .htp-tool__name')].map((e) => e.textContent.trim()).join(',')",
                );
            const shown = await waitFor(
                'one card for each of the two subagents in the conversation',
                async () => {
                    const names = await subagentNames();

                    return names.split(',').length === 2 && /delegator/i.test(names) && /reviewer/i.test(names)
                        ? names
                        : false;
                },
                10000,
            );

            await shot('04b-nested-subagents');
            await waitFor('the answer of the subagent the subagent started', async () =>
                (await text()).includes('the reviewer answered: task received'),
            );
            await waitFor('the run of the nesting to end', async () => !(await agentWorks()), 30000);
            console.log(`✓ a subagent started by a subagent is shown in the conversation (${shown})`);
        } finally {
            removeSmokeAgents();

            if (madeAgentsFolder) {
                rmdirSync(smokeAgents);
            }
        }
    }

    // Code mode is switched on in Settings. The Tools tab then lists its tool, and a session runs a program that
    // combines two reading tools. It is switched off again afterwards.
    const codeModeRow = `[...document.querySelectorAll('.htp-settings__row')].find((row) => /code mode/i.test(row.textContent))`;
    const codeModeSwitch = `${codeModeRow}?.querySelector('input[role=switch]')`;
    const codeModeOn = () => evaluate(`${codeModeSwitch}?.checked === true`);
    const switchCodeMode = () => evaluate(`${codeModeSwitch}.click()`);
    const openSettings = async () => {
        await click('.htp-destination', 'Settings');
        await waitFor('the Code mode switch', () => evaluate(`!!${codeModeSwitch}`), 10000);
    };

    // Switching it rebuilds the controllers, which waits for a run to end.
    await waitFor('the run before code mode to end', async () => !(await agentWorks()), 30000);
    await openSettings();
    await switchCodeMode();
    await waitFor('Code mode to be on', codeModeOn, 10000);
    await shot('04c-code-mode-setting');
    await click('.htp-destination', 'Customizations');
    await click('[role=tab]', 'Tools');
    await waitFor(
        'the Code mode tool in the table',
        async () => {
            const row = await toolRow('execute_typescript');

            return row && !row.excluded ? row : false;
        },
        30000,
    );
    await shot('04d-code-mode-tool');
    await click('.htp-new-session');
    await waitFor('the welcome screen before code mode', async () => (await text()).includes("what's the move"));
    await evaluate("document.querySelector('.htp-composer__input').focus()");
    await type('[mock:code-any]');
    await press('Enter', 'Enter', 13);
    await waitFor('the answer of the program', async () =>
        (await text()).includes('the program answered: ran, and returned'),
    );
    await waitFor('the run of the program to end', async () => !(await agentWorks()), 30000);
    await openSettings();
    await switchCodeMode();
    await waitFor('Code mode to be off', async () => !(await codeModeOn()), 10000);
    console.log(
        '✓ code mode: switched on in Settings, listed in the Tools tab, and a session runs a program that combines the reading tools',
    );

    await click('[role=tab]', 'Sandboxes');
    const sandboxPanel = 'document.querySelector(".htp-settings [role=tabpanel]:not([hidden])")';
    const sandboxControl = (label) =>
        `[...${sandboxPanel}.querySelectorAll('label')].find((label) => label.firstChild.textContent.trim() === ${JSON.stringify(label)})?.querySelector('input, select')`;
    const sandboxName = sandboxControl('Name');
    const sandboxProfile = sandboxControl('Profile');
    const sandboxExecution = sandboxControl('Command execution');
    const sandboxWorkspace = sandboxControl('Workspace');
    const assignmentTable = `${sandboxPanel}.querySelector('table[aria-label="Current sandbox assignments"]')`;
    const deleteSandbox = `[...${sandboxPanel}.querySelectorAll('button')].find((button) => button.textContent === 'Delete profile')`;
    await waitFor('the Docker sandbox settings', () => evaluate(`Boolean(${sandboxName})`));
    await evaluate(`${sandboxName}.focus()`);
    await type('Smoke Docker profile');
    await click('.htp-settings [role=tabpanel]:not([hidden]) button', 'Create profile');
    const profileId = await waitFor('the saved Docker profile', () =>
        evaluate(
            `[...${sandboxProfile}.options].find((option) => option.textContent === 'Smoke Docker profile')?.value`,
        ),
    );
    const assignSandbox = (value) =>
        evaluate(`{
            const select = ${sandboxExecution};
            select.value = ${JSON.stringify(value)};
            select.dispatchEvent(new Event('change', { bubbles: true }));
        }`);

    await assignSandbox(profileId);
    await waitFor('the saved workspace sandbox assignment', () =>
        evaluate(
            `${sandboxExecution}.value === ${JSON.stringify(profileId)} && !${sandboxExecution}.matches(':disabled') &&
                ${deleteSandbox}?.disabled && ${assignmentTable}?.querySelector('th[scope="row"]')?.textContent === ${sandboxWorkspace}.value &&
                ${assignmentTable}?.querySelector('td')?.textContent === 'Smoke Docker profile'`,
        ),
    );
    await click('table[aria-label="Current sandbox assignments"] button', 'Unassign');
    await waitFor('the workspace to return to local execution', () =>
        evaluate(
            `${sandboxExecution}.value === '' && !${sandboxExecution}.matches(':disabled') &&
                ${deleteSandbox}?.disabled === false && !${assignmentTable}`,
        ),
    );
    console.log('✓ Sandboxes: created a Docker profile, assigned it to the workspace, and restored local execution');

    await click('.htp-new-session');
    const chatSandbox =
        'document.querySelector(\'.htp-main__pane:not([hidden]) .htp-composer select[aria-label="Chat sandbox"]\')';
    const selectChatSandbox = (value) =>
        evaluate(`{
            const select = ${chatSandbox};
            select.value = ${JSON.stringify(value)};
            select.dispatchEvent(new Event('change', { bubbles: true }));
        }`);

    await waitFor('the new chat sandbox picker', () => evaluate(`${chatSandbox}?.value === 'workspace'`));
    await selectChatSandbox('local');
    await evaluate("document.querySelector('.htp-composer__input').focus()");
    await type('Check the saved chat sandbox choice');
    await press('Enter', 'Enter', 13);
    const savedSandboxChat = async () =>
        (await runtimeGet('/htp/sessions?all=1')).find(({ title }) => title === 'Check the saved chat sandbox choice');
    const runtimeAccess = await evaluate('window.htp.bootstrap()');
    await waitFor('the chat to use its saved local override', async () => {
        const chat = await savedSandboxChat();

        if (
            chat?.sandboxProfileId !== null ||
            !(await evaluate(`${chatSandbox}?.value === 'local' && !${chatSandbox}.disabled`))
        ) {
            return false;
        }

        // The renderer can see agent_end just before the runtime finishes dispatch. Probe with the saved value.
        const url = new URL(`/htp/sessions/${encodeURIComponent(chat.id)}/sandbox`, runtimeAccess.serverUrl);
        url.searchParams.set('workspace', chat.workspacePath);
        const response = await fetch(url, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${runtimeAccess.token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ selection: null }),
        });

        return response.ok;
    });
    await selectChatSandbox(profileId);
    await waitFor(
        'the saved Docker override',
        async () =>
            (await savedSandboxChat())?.sandboxProfileId === profileId &&
            (await evaluate(`${chatSandbox}?.value === ${JSON.stringify(profileId)} && !${chatSandbox}.disabled`)),
    );
    await selectChatSandbox('workspace');
    await waitFor('the chat to inherit its workspace default', async () => {
        const chat = await savedSandboxChat();

        return (
            chat &&
            chat.sandboxProfileId === undefined &&
            (await evaluate(`${chatSandbox}?.value === 'workspace' && !${chatSandbox}.disabled`))
        );
    });
    console.log('✓ Chat sandboxes: set the draft override, changed it in chat, and restored inheritance');

    // Plan mode: the plan is written to a file, reviewed in the conversation, and approval carries it out in Agent mode.
    await click('.htp-new-session');
    await waitFor('the welcome screen before planning', async () => (await text()).includes("what's the move"));
    // The welcome heading can render before modes are ready after a controller rebuild.
    // Match the visible label, not whitespace from decorative SVG markup, and wait for an enabled trigger.
    await waitFor('the enabled Agent picker before planning', () =>
        evaluate(`(() => {
            const trigger = [...document.querySelectorAll('.htp-composer__context .cyber-dropdown__trigger')]
                .find((button) => button.querySelector('.htp-truncate')?.textContent === 'Agent' && !button.disabled && button.getClientRects().length > 0);
            if (!trigger) return false;
            trigger.click();
            return true;
        })()`),
    );
    await waitFor('the agent menu', () => evaluate("!!document.querySelector('[role=menuitem]')"));
    await click('[role=menuitem]', 'Review');
    await waitFor('Review selected in the composer', () =>
        evaluate(`[...document.querySelectorAll('.htp-composer__context .cyber-dropdown__trigger')]
            .some((button) => button.querySelector('.htp-truncate')?.textContent === 'Review')`),
    );
    await click('.htp-composer__context .cyber-dropdown__trigger', 'Review');
    await waitFor('Plan in the reopened mode picker', () => click('[role=menuitem]', 'Plan'));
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

    // Create through the workspace-root context menu, then verify the result on disk and in the tree.
    await evaluate('document.querySelector(\'[role=tree][aria-label="Workspace files"]\')?.focus()');
    await press('ContextMenu', 'ContextMenu', 93);
    await waitFor('the Files context menu', () => evaluate("!!document.querySelector('[role=menu]')"));

    if (!(await click('.htp-menu--floating [role=menuitem]', 'New File'))) {
        throw new Error('The Files context menu has no New File action');
    }

    const newFile = await waitFor('the dialog for a new file', dialogFacts);

    if (!(
        newFile.role === 'dialog' &&
        newFile.value === '' &&
        newFile.selected === '' &&
        newFile.focus === 'input' &&
        newFile.confirmDisabled === true &&
        newFile.buttons.join() === 'CANCEL,CREATE'
    )) {
        throw new Error(`The dialog for a new file is not as it should be: ${JSON.stringify(newFile)}`);
    }

    await shot('05a-new-file-dialog');
    await type('__htp_smoke_panel__.txt');
    await press('Enter', 'Enter', 13);
    await waitFor('the dialog for a new file to close', dialogIsClosed, 5000);
    await waitFor('the new file to be made', () => (existsSync(panelFile) ? true : false), 10000);
    await waitFor(
        'the new file in the tree',
        () =>
            evaluate(
                "[...document.querySelectorAll('.htp-filerow')].some((row) => row.textContent.includes('__htp_smoke_panel__.txt'))",
            ),
        10000,
    );
    console.log('✓ a new file from the Files panel asks for its name in the dialog, and the tree shows it');

    await click('.htp-filerow--entry', basename(panelFile));
    const editorInput = '.htp-main__pane:not([hidden]) .monaco-editor :is(.native-edit-context, textarea.inputarea)';
    await waitFor('the file editor to take focus', () =>
        evaluate(`(() => {
            const input = document.querySelector('${editorInput}');
            input?.focus();
            return Boolean(input && document.activeElement === input);
        })()`),
    );
    const unsavedMarker = () =>
        evaluate("Boolean(document.querySelector('.htp-main__pane:not([hidden]) .htp-file__dirty'))");
    const savedText = 'Saved with the keyboard shortcut';
    await type(savedText);
    await waitFor('the file to have unsaved changes', unsavedMarker);
    await press('s', 'KeyS', 83, 2);
    await waitFor('Ctrl+S to write the edited file to disk', () => readFileSync(panelFile, 'utf8') === savedText);
    await waitFor('the unsaved marker to clear', async () => !(await unsavedMarker()));
    console.log('✓ Ctrl+S saved a file from the focused editor');

    const selectedTab = () =>
        evaluate("document.querySelector('.htp-tabs [role=tab][aria-selected=true] .htp-truncate')?.textContent");
    const conversationTab = await evaluate("document.querySelector('.htp-tabs [role=tab] .htp-truncate')?.textContent");
    await press('PageUp', 'PageUp', 33, 2);
    await waitFor('Ctrl+PageUp to select the previous tab', async () => (await selectedTab()) === 'package.json');
    await press('PageDown', 'PageDown', 34, 2);
    await waitFor('Ctrl+PageDown to select the next tab', async () => (await selectedTab()) === basename(panelFile));
    await press('PageDown', 'PageDown', 34, 2);
    await waitFor('Ctrl+PageDown to wrap to the conversation', async () => (await selectedTab()) === conversationTab);
    await press('PageUp', 'PageUp', 33, 2);
    await waitFor('Ctrl+PageUp to wrap to the last tab', async () => (await selectedTab()) === basename(panelFile));
    await click(`.htp-tab__close[aria-label="Close ${basename(panelFile)}"]`);
    console.log('✓ Ctrl+PageUp and Ctrl+PageDown cycle through open tabs');

    if (process.platform !== 'win32') {
        const terminalText = () => evaluate("document.querySelector('.htp-terminal .xterm-rows')?.innerText ?? ''");
        const terminalInput = async (input) => {
            await type(input);
            await press('Enter', 'Enter', 13);
        };
        const toggleTerminal = () => press('`', 'Backquote', 192, 2);
        const previousTab = await selectedTab();
        await toggleTerminal();
        await waitFor('the workspace shell prompt and keyboard focus', async () => {
            const focused = await evaluate("Boolean(document.activeElement?.closest('.htp-terminal'))");

            return focused && Boolean((await terminalText()).trim());
        });
        await terminalInput('test -t 0 && printf "HTP_TTY:%s:%s\\n" "$PWD" "$$"; HTP_TERMINAL_STATE=retained');
        const shellPid = await waitFor('the interactive shell PID and workspace path', async () => {
            const line = (await terminalText())
                .split('\n')
                .find((value) => value.startsWith(`HTP_TTY:${projectRoot}:`));
            const pid = Number(line?.split(':').at(-1));

            return Number.isSafeInteger(pid) && pid > 0 ? pid : false;
        });

        await toggleTerminal();
        await waitFor(
            'Ctrl+backtick to restore the previously selected tab',
            async () => (await selectedTab()) === previousTab,
        );
        await toggleTerminal();
        await waitFor('Ctrl+backtick to focus the existing terminal', async () =>
            evaluate("Boolean(document.activeElement?.closest('.htp-terminal'))"),
        );
        await terminalInput('printf "HTP_RUNNING\\n"; sleep 30');
        await waitFor('a running terminal command', async () =>
            (await terminalText()).split('\n').includes('HTP_RUNNING'),
        );
        await press('c', 'KeyC', 67, 2);
        await terminalInput('printf "HTP_STATE:%s\\n" "$HTP_TERMINAL_STATE"');
        await waitFor(
            'the same shell keeps its state and accepts input after Ctrl+C',
            async () => (await terminalText()).split('\n').includes('HTP_STATE:retained'),
            5000,
        );

        await click('[aria-label="Close Terminal"]');
        await waitFor('the shell process to stop when its tab closes', () => {
            try {
                process.kill(shellPid, 0);

                return false;
            } catch (error) {
                return error.code === 'ESRCH';
            }
        });
        console.log('✓ Ctrl+backtick toggles the workspace terminal and preserves its shell');
    }

    await click('.htp-destination', 'Customizations');
    await waitFor('the customizations view', customizationTabs);
    await shot('06-customizations');
    console.log('✓ customizations view lists discovered configuration');

    // The `New` menu: an entry with a name to choose asks for it in a dialog of the window. Electron has no
    // `window.prompt`, which threw here and left nothing happen at all.
    const tabTitles = () =>
        evaluate(
            "[...document.querySelectorAll('.htp-tabs > .htp-tab')].map((tab) => tab.innerText.replace(/\\s+/g, ' ').trim())",
        );
    const create = async (entry, file, onScreen = `name:${createdName}`) => {
        await click('.htp-tabs > .htp-tab', 'Customizations');
        await click('.htp-view .cyber-dropdown__trigger', 'New');
        await click('.htp-menu--floating [role=menuitem]', entry);
        const opened = await waitFor(`the dialog that asks for a name for ${entry}`, dialogFacts);
        const problemsWithDialog = [];

        if (opened.role !== 'dialog') {
            problemsWithDialog.push('the dialog does not have a dialog role');
        }

        if (!opened.focus) {
            problemsWithDialog.push('the field does not have the keyboard');
        }

        if (opened.buttons.length !== 2 || opened.buttons.some((label) => label.trim().length === 0)) {
            problemsWithDialog.push(`the buttons are not both labelled: ${JSON.stringify(opened.buttons)}`);
        }

        if (opened.confirmDisabled !== true) {
            problemsWithDialog.push('an empty name can be confirmed');
        }

        if (!opened.title) {
            problemsWithDialog.push('the dialog has no title');
        }

        if (problemsWithDialog.length > 0) {
            throw new Error(`For "${entry}", ${problemsWithDialog.join('; ')}: ${JSON.stringify(opened)}`);
        }

        await type(createdName);
        await delay(200);
        const typed = await dialogFacts();

        if (typed?.confirmDisabled !== false) {
            throw new Error(`For "${entry}", a typed name cannot be confirmed: ${JSON.stringify(typed)}`);
        }

        await shot(`06a-new-${file.slice(projectRoot.length + 1).replace(/[^\w]+/g, '-')}`);
        await press('Enter', 'Enter', 13);
        await waitFor(`the dialog for ${entry} to close`, dialogIsClosed, 10000);
        await waitFor(`${file} to be made`, () => (existsSync(file) ? true : false), 10000);
        await waitFor(
            `${file} to open in a tab`,
            async () => {
                const titles = await tabTitles();

                return titles.some((tabTitle) => tabTitle.startsWith(file.split('/').at(-1))) ? titles : false;
            },
            10000,
        );
        // What is on screen is the new file, made from the template: the instruction file and the hooks file by a
        // line of theirs, the skill and the agent by the name they were given.
        await waitFor(`the content of ${file} on screen`, () => visibleEditorHas(onScreen));
    };

    // Escape leaves the dialog without making anything.
    await click('.htp-tabs > .htp-tab', 'Customizations');
    await click('.htp-view .cyber-dropdown__trigger', 'New');
    await click('.htp-menu--floating [role=menuitem]', 'Custom agent');
    await waitFor('the dialog of the custom agent', dialogFacts);
    await type('not-made');
    await press('Escape', 'Escape', 27);
    await waitFor('the dialog to close on Escape', dialogIsClosed, 5000);
    await delay(600);

    if (existsSync(join(projectRoot, '.htp', 'agents', 'not-made.agent.md'))) {
        throw new Error('Escape in the dialog still made the file');
    }

    for (const [entry, file, onScreen] of [
        ['Instruction file', createdCustomizations[0], 'Describewhattheagentshouldkeepinmind'],
        ['Skill', createdCustomizations[1]],
        ['Custom agent', createdCustomizations[2]],
        ['Hooks config', createdCustomizations[3], '"version":1'],
    ]) {
        await create(entry, file, onScreen);
    }

    // The new files are picked up: they are listed now.
    await click('.htp-destination', 'Customizations');
    await waitFor(
        'the new skill to be listed',
        async () => ((await text()).includes(createdName) ? true : false),
        10000,
    );
    console.log(
        '✓ the New menu asks for a name in a dialog of the window, makes the file and opens it; Escape makes nothing',
    );

    const setCreationScope = (scope) =>
        evaluate(`(() => {
        const select = document.querySelector('[aria-label="New customization scope"]');
        select.value = ${JSON.stringify(scope)};
        select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);

    await setCreationScope('global');
    await create('Skill', globalSkill);
    await click('.htp-tabs > .htp-tab', 'Customizations');
    await click('.htp-sections [role=tab]', 'Skills');
    await waitFor('the global skill to be listed as shadowed by the workspace skill', () =>
        evaluate(`(() => [...document.querySelectorAll('.htp-view__body tr')].some(row =>
            row.querySelector('button')?.title === ${JSON.stringify(`Open ${globalSkill}`)} &&
            row.textContent.includes('Shadowed')))()`),
    );
    await setCreationScope('workspace');
    console.log('✓ the New menu can create and list a global skill while a workspace is open');

    // The entries with a fixed name make their file without asking. They go where a project may have its own file,
    // so each is made only where the project has none, and only what was made is removed afterwards.
    const skippedFixed = [];

    for (const [entry, file, onScreen] of [
        ['AGENTS.md', fixedCustomizations[0], '#Projectinstructions'],
        ['MCP servers config', fixedCustomizations[1], 'mcpServers'],
        ['Language servers config', fixedCustomizations[2], 'lspServers'],
    ]) {
        if (existsSync(file)) {
            skippedFixed.push(file.slice(projectRoot.length + 1));
            continue;
        }

        await click('.htp-tabs > .htp-tab', 'Customizations');
        await click('.htp-view .cyber-dropdown__trigger', 'New');
        await click('.htp-menu--floating [role=menuitem]', entry);
        await waitFor(`${file} to be made`, () => (existsSync(file) ? true : false), 10000);
        madeFixedCustomizations.add(file);
        await waitFor(`the content of ${file} on screen`, () => visibleEditorHas(onScreen), 10000);

        // No dialog came up for these, and none is open.
        if (!(await dialogIsClosed())) {
            throw new Error(`"${entry}" asked for a name although its file name is fixed`);
        }

        const contents = readFileSync(file, 'utf8');

        if (entry === 'AGENTS.md') {
            if (!contents.includes('# Project instructions')) {
                throw new Error('AGENTS.md is missing the project instructions template');
            }
        } else {
            const config = JSON.parse(contents);
            const key = entry === 'MCP servers config' ? 'mcpServers' : 'lspServers';

            if (!config[key] || typeof config[key] !== 'object' || Array.isArray(config[key])) {
                throw new Error(`${entry} is missing its ${key} object`);
            }
        }
    }

    if (skippedFixed.length > 0) {
        console.log(`  (the project has its own ${skippedFixed.join(', ')}; those entries were left alone)`);
    }

    console.log('✓ the entries of the New menu with a fixed name make usable files');

    // What the New menu made goes before the next step, which needs the workspace as it was: a language server
    // config of the project's own names a server that is not installed here, in place of the built-in one. The tabs
    // of those files close first, or each would ask once more for its file once it is gone and log an error. The
    // workspace is rescanned so that the agent's configuration matches the files again.
    // The tab of a file carries the path in its title; the tab of the same file that is on screen is the one to go.
    for (const file of [...createdCustomizations, ...madeFixedCustomizations]) {
        const stillOpen = `[...document.querySelectorAll('.htp-tab__select')].some((tab) => tab.getAttribute('title') === ${JSON.stringify(file)})`;

        if (await evaluate(stillOpen)) {
            await evaluate(
                `[...document.querySelectorAll('.htp-tab__select')].find((tab) => tab.getAttribute('title') === ${JSON.stringify(file)}).parentElement.querySelector('.htp-tab__close').click()`,
            );
            await waitFor(`the tab of ${file.slice(projectRoot.length + 1)} to close`, () => evaluate(`!${stillOpen}`));
        }
    }

    removeCreatedCustomizations();
    removeFixedCustomizations();
    await evaluate(
        `(async () => {
            const { serverUrl, token } = await window.htp.bootstrap();
            await fetch(serverUrl + '/htp/workspaces/refresh', {
                method: 'POST',
                headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
                body: JSON.stringify({ path: ${JSON.stringify(projectRoot)} }),
            });
        })()`,
    );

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

    await click('.htp-new-session');
    await waitFor('a new chat for file links', async () => (await text()).includes("what's the move"));
    await evaluate("document.querySelector('.htp-composer__input').focus()");
    await type('[mock:markdown-link]');
    await press('Enter', 'Enter', 13);
    await waitFor('the assistant reply with both file links and a Markdown copy button', () =>
        evaluate(`(() => {
            const reply = [...document.querySelectorAll('.htp-msg--assistant')].find((message) => message.textContent.includes('README.md:35'));
            return reply?.querySelectorAll('.htp-md a[href]').length === 2 &&
                !!reply.querySelector('[aria-label="Copy response as Markdown"]');
        })()`),
    );
    const editorLine = () =>
        evaluate(`new Promise((resolve) => {
            if (!window.require || !document.querySelector('.htp-file .monaco-editor')) return resolve(0);
            window.require(['vs/editor/editor.main'], (monaco) => {
                const editor = monaco.editor.getEditors().find((item) => item.getModel()?.uri.path === ${JSON.stringify(join(projectRoot, 'README.md'))});
                resolve(editor?.getPosition()?.lineNumber ?? 0);
            });
        })`);

    await click('.htp-msg--assistant .htp-md a', 'README.md:35');
    await waitFor('the Markdown file link to open README.md at line 35', async () => (await editorLine()) === 35);
    await click('.htp-tabs > button.htp-tab', '[mock:markdown-link]');
    await click('.htp-msg--assistant .htp-md a', 'Jump to line 60');
    await waitFor(
        'the second link to navigate the already open file to line 60',
        async () => (await editorLine()) === 60,
    );
    console.log('✓ Markdown file links open the editor at the requested line');

    // A menu taller than the room around its trigger takes the room there is and scrolls. The menu of the workspace
    // chip lists every recent workspace, so the runtime is given many of them, and the page is shown in a viewport
    // not much taller than that menu wants to be.
    const packages = readdirSync(join(projectRoot, 'node_modules'))
        .filter((name) => !name.startsWith('.'))
        .slice(0, 60)
        .map((name) => join(projectRoot, 'node_modules', name));

    await evaluate(
        `(async () => {
            const { serverUrl, token } = await window.htp.bootstrap();
            await fetch(serverUrl + '/htp/settings', {
                method: 'PUT',
                headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
                body: JSON.stringify({ recentWorkspaces: ${JSON.stringify(packages)} }),
            });
        })()`,
    );
    // The page is shown in a smaller viewport than the window, which the page cannot tell from a smaller window.
    const small = { width: 980, height: 600, deviceScaleFactor: 1, mobile: false };
    await command('Emulation.setDeviceMetricsOverride', small);
    await command('Page.reload');
    await waitFor(
        'the welcome screen in the small window',
        async () => {
            const body = await text();

            return body.includes("what's the move") && body.includes('runtime online') && !body.includes('opening ')
                ? body
                : false;
        },
        60000,
    );
    await delay(1000);
    const long = await openMenu('.htp-composer__context .cyber-dropdown__trigger');

    if (!(long.menu.inside && long.menu.scrolls && long.menu.firstRowReachable)) {
        throw new Error(`A long menu does not fit the window and scroll: ${JSON.stringify(long)}`);
    }

    await shot('10-long-menu');
    // The mouse wheel scrolls it, up to its last entry, which can then be pointed at.
    const overMenu = await evaluate(
        `(() => {
            const r = document.querySelector('.htp-menu--floating').getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        })()`,
    );

    await command('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: overMenu.x,
        y: overMenu.y,
        deltaX: 0,
        deltaY: 10000,
    });
    await delay(600);
    const end = await menuFacts();

    if (!(end.scrollTop > 0 && end.lastRowReachable && end.inside)) {
        throw new Error(`The mouse wheel does not scroll a long menu: ${JSON.stringify(end)}`);
    }

    // The keyboard turns around at both ends of the menu instead of leaving it, and the arrow keys move in it. It
    // ends on the first row, with the menu scrolled back to the top.
    const focusedRow = () =>
        evaluate(
            `(() => {
                const rows = [...document.querySelectorAll('.htp-menu--floating [role=menuitem]')];
                return rows.indexOf(document.activeElement?.closest('[role=menuitem]'));
            })()`,
        );
    const rowQuery = "document.querySelectorAll('.htp-menu--floating [role=menuitem]')";
    const lastRow = await evaluate(`${rowQuery}.length - 1`);
    await evaluate(`[...${rowQuery}].at(-1).focus()`);

    const step = async (key, code, keyCode, modifiers = 0) => {
        await press(key, code, keyCode, modifiers);
        await delay(200);

        return focusedRow();
    };
    const keyboard = {
        tabFromLast: await step('Tab', 'Tab', 9),
        backFromFirst: await step('Shift+Tab', 'Tab', 9, 8),
        downFromLast: await step('ArrowDown', 'ArrowDown', 40),
        upFromFirst: await step('ArrowUp', 'ArrowUp', 38),
        downAgain: await step('ArrowDown', 'ArrowDown', 40),
    };

    if (!(keyboard.tabFromLast === 0 && keyboard.backFromFirst === lastRow && keyboard.downFromLast === 0)) {
        throw new Error(`The keyboard does not stay in a menu: ${JSON.stringify(keyboard)}`);
    }

    if (!(keyboard.upFromFirst === lastRow && keyboard.downAgain === 0)) {
        throw new Error(`The arrow keys do not move in a menu: ${JSON.stringify(keyboard)}`);
    }

    // It stays next to its trigger when the window changes size. Now there is more room
    // below the chip than above it, so the menu changes sides.
    await command('Emulation.setDeviceMetricsOverride', { ...small, width: 1100, height: 820 });
    await delay(800);
    const chip = await placeOf('.htp-composer__context .cyber-dropdown__trigger');
    const moved = await menuFacts();
    const nextToTrigger = Math.abs(moved.bottom - chip.top) <= 12 || Math.abs(moved.top - chip.bottom) <= 12;

    if (!(moved.inside && nextToTrigger && moved.scrolls && moved.firstRowReachable)) {
        throw new Error(
            `The menu did not follow its trigger to the new window size: ${JSON.stringify({ chip, moved })}`,
        );
    }

    // A change of layout that is neither a scroll nor a resize moves the chip, and the menu with it: text in the
    // prompt box makes it taller, which moves the row of chips above it.
    const setPrompt = (value) =>
        evaluate(
            `(() => {
                const input = document.querySelector('.htp-composer__input');
                Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
                input.dispatchEvent(new Event('input', { bubbles: true }));
            })()`,
        );

    await setPrompt('one\ntwo\nthree\nfour\nfive\nsix\nseven\neight');
    await delay(600);
    const shifted = await placeOf('.htp-composer__context .cyber-dropdown__trigger');
    const followed = await menuFacts();
    await setPrompt('');
    const movedWithIt =
        Boolean(shifted && followed) &&
        Math.abs(shifted.y - chip.y) > 20 &&
        Math.abs(followed.top - shifted.bottom) <= 12 &&
        followed.inside;

    if (!movedWithIt) {
        throw new Error(
            `The menu did not follow its trigger through a change of layout: ${JSON.stringify({ chip, shifted, moved, followed })}`,
        );
    }

    await press('Escape', 'Escape', 27);
    await waitFor('the long menu to close', menuIsClosed, 5000);
    console.log(
        '✓ a long menu takes the room there is, scrolls, keeps the keyboard, and follows its trigger when the window or the layout changes',
    );

    const problemsAfterBoot = problems.filter((problem) => !/MESA-LOADER|Vaapi|vaapi|GPU process|dbus/i.test(problem));

    if (problemsAfterBoot.length > 0) {
        throw new Error(`Renderer reported problems:\n${problemsAfterBoot.join('\n')}`);
    }

    if (process.platform !== 'win32') {
        await evaluate(`(() => {
            const appendChild = HTMLElement.prototype.appendChild;
            HTMLElement.prototype.appendChild = function (child) {
                if (this.matches('.htp-terminal__screen')) throw new Error('Fixture terminal mount failure');
                return appendChild.call(this, child);
            };
        })()`);
        await press('`', 'Backquote', 192, 2);
        await waitFor('the terminal error to stay inside its tab', async () =>
            evaluate(
                "Boolean(document.querySelector('.htp-root .htp-tabs') && document.querySelector('.htp-terminal-error')?.innerText.includes('Fixture terminal mount failure'))",
            ),
        );
        await press('`', 'Backquote', 192, 2);
        await waitFor('the chat to still work after the failed terminal load', async () =>
            evaluate("Boolean(document.querySelector('.htp-main__pane:not([hidden]) .htp-composer__input'))"),
        );
        await press('`', 'Backquote', 192, 2);
        await click('.htp-terminal-error button', 'Reload window');
        await waitFor(
            'the restored terminal tab to start a fresh shell',
            async () =>
                evaluate(
                    "Boolean(document.querySelector('.htp-main__pane:not([hidden]) .xterm-rows')?.innerText.trim())",
                ),
            15000,
        );
        await click('[aria-label="Close Terminal"]');
        console.log('✓ a failed terminal load leaves chat usable and reload restores the terminal tab');
    }

    if (process.platform === 'linux') {
        const exit = once(child, 'exit', { signal: AbortSignal.timeout(20_000) });
        await evaluate('setTimeout(() => window.close(), 0); undefined');
        const [code] = await exit;
        const runtimeLog = readFileSync(join(profile, 'logs', 'runtime.log'), 'utf8');

        if (code !== 0 || !runtimeLog.includes('Runtime stopped') || !runtimeLog.includes('runtime exit code=0')) {
            throw new Error('Electron quit before the runtime completed graceful shutdown');
        }

        console.log('✓ closing the last window waits for graceful runtime shutdown');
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
