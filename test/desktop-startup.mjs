// Starts the app the way a user starts it who has no project: no folder on the command line, and the data folder in
// its default place, and checks that the data folder keeps its name.
//
//   node test/desktop-startup.mjs     from the project folder, after `npm run build`
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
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

    socket.close();
    finish();
} catch (error) {
    finish(error instanceof Error ? error : new Error(String(error)));
}
