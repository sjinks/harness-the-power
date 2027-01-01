#!/usr/bin/env node
// Development workflow. It compiles the agent runtime, serves the renderer from Vite's dev server with hot reload,
// and restarts the runtime whenever its build changes.
//
//   node scripts/dev.mjs                   in a browser tab, with the runtime started by this script
//   node scripts/dev.mjs --shell           in the Electron shell, which starts and restarts the runtime itself
//   node scripts/dev.mjs --mock            with the scripted model, so no provider key or Ollama is needed
//   node scripts/dev.mjs --workspace DIR   with this folder opened at startup (default: the project folder)
//   node scripts/dev.mjs --port 5173       Vite's port
//   node scripts/dev.mjs --no-open         without opening a browser tab
//
// Models are configured the way the app reads them: keys in the environment or in a `.env` file, or Ollama. Data goes
// to `.htp/` in the project, which is not committed, so developing never touches the data of the installed app.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import './patch-observer-continuation.mjs';
import './copy-builtin-agents.mjs';
import { createServer } from 'vite';

const require = createRequire(import.meta.url);
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

const options = { shell: false, mock: false, open: true, port: 5173, workspace: root };

for (let index = 2; index < process.argv.length; index += 1) {
    const argument = process.argv[index];
    const value = () => {
        const next = process.argv[index + 1];

        if (next === undefined) {
            fail(`${argument} needs a value.`);
        }

        index += 1;

        return next;
    };

    if (argument === '--shell') {
        options.shell = true;
    } else if (argument === '--mock') {
        options.mock = true;
    } else if (argument === '--no-open') {
        options.open = false;
    } else if (argument === '--workspace') {
        options.workspace = resolve(value());
    } else if (argument === '--port') {
        options.port = Number(value());
    } else {
        fail(`Unknown argument: ${argument}`);
    }
}

const runtimeEntry = join(root, 'dist', 'runtime', 'main.js');
/** Fixed, so that a restarted runtime keeps its address and an open page finds it again. */
const runtimePort = options.port + 1000;
const token = randomBytes(24).toString('hex');
const dataDir = join(root, '.htp', options.shell ? 'shell' : 'dev');
const children = new Set();
let stopping = false;

function fail(message) {
    console.error(message);
    process.exit(2);
}

/** Starts a process that ends with this one, whatever ends it. */
function start(command, args, env, stdio) {
    const child = spawn(command, args, { cwd: root, env: { ...process.env, ...env }, stdio });
    children.add(child);
    child.once('exit', () => children.delete(child));

    return child;
}

function stop() {
    if (stopping) {
        return;
    }

    stopping = true;

    for (const child of children) {
        child.kill('SIGTERM');
    }

    setTimeout(() => {
        for (const child of children) {
            child.kill('SIGKILL');
        }

        process.exit(0);
    }, 1500).unref();
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, stop);
}

/** Opens a URL in the default browser without waiting for it. */
function openInBrowser(url) {
    let command;

    if (process.platform === 'darwin') {
        command = 'open';
    } else if (process.platform === 'win32') {
        command = 'cmd';
    } else {
        command = 'xdg-open';
    }

    const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];

    try {
        const child = spawn(command, args, { stdio: 'ignore', detached: true });
        child.on('error', () => undefined);
        child.unref();
    } catch {
        // The address is printed either way.
    }
}

const vite = await createServer({ configFile: join(root, 'vite.config.ts'), server: { port: options.port } });
await vite.listen();
const origin = `http://localhost:${options.port}`;
console.log(`Renderer with hot reload at ${origin}`);

// The runtime is compiled in the background. Its files are only written when it compiles, so a change there is a build.
// The first build rewrites every file, so the runtime is only started once the compiler reports it.
const compiler = start(
    process.execPath,
    [
        join(root, 'node_modules', 'typescript', 'bin', 'tsc'),
        '-p',
        'tsconfig.node.json',
        '--watch',
        '--preserveWatchOutput',
    ],
    {},
    ['ignore', 'pipe', 'inherit'],
);

/** The runtime process this script runs, and its address once it has reported in. The shell runs its own instead. */
let runtime = { child: undefined, url: undefined };
let announced = false;

async function call(url, path, body) {
    const response = await fetch(`${url}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });

    if (!response.ok) {
        throw new Error((await response.json().catch(() => ({}))).error ?? `HTTP ${response.status}`);
    }

    return response.json();
}

function startRuntime() {
    if (runtime.child) {
        runtime.child.kill('SIGTERM');
    }

    const child = start(
        process.execPath,
        [runtimeEntry],
        {
            HTP_APP_ROOT: root,
            HTP_DATA_DIR: dataDir,
            HTP_TOKEN: token,
            HTP_PORT: String(runtimePort),
            HTP_RENDERER_ORIGIN: origin,
            ...(options.mock ? { HTP_MOCK_MODEL: '1' } : {}),
        },
        ['ignore', 'pipe', 'inherit'],
    );

    runtime = { child, url: undefined };
    let buffer = '';
    child.stdout.on('data', (chunk) => {
        buffer += String(chunk);

        for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n')) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            let message;

            try {
                message = JSON.parse(line);
            } catch {
                continue;
            }

            if (message?.type === 'ready' && runtime.child === child) {
                runtime.url = message.url;
                void runtimeIsUp(message.url);
            } else if (message?.type === 'error') {
                console.error(`The runtime did not start:\n${message.message}`);
            }
        }
    });
    child.once('exit', (code) => {
        if (runtime.child !== child) {
            return;
        }

        runtime = { child: undefined, url: undefined };

        if (!stopping) {
            console.error(`The runtime exited (code ${code}) and starts again in a moment.`);
            setTimeout(startRuntime, 1500);
        }
    });
}

async function runtimeIsUp(url) {
    try {
        await call(url, '/htp/workspaces/open', { path: options.workspace });
    } catch (error) {
        console.warn(`Could not open ${options.workspace}: ${error.message}`);
    }

    if (announced) {
        console.log(`The runtime is back at ${url}. An open page reconnects on its own.`);

        return;
    }

    announced = true;
    const page = `${origin}/?server=${encodeURIComponent(url)}&token=${encodeURIComponent(token)}`;
    console.log(`\n  Harness the Power: ${page}\n`);

    if (options.mock) {
        console.log(
            'The scripted model answers a directive in the message, such as [mock:files], [mock:write], [mock:ask] or [mock:plan].\n',
        );
    }

    if (options.open) {
        openInBrowser(page);
    }
}

let restartTimer;

/** Runs a runtime process on the new build. A failed build wrote nothing, so the previous build keeps running. */
function buildForBrowser(summary) {
    if (Number(summary[1]) > 0 || !existsSync(runtimeEntry)) {
        return;
    }

    clearTimeout(restartTimer);
    // Give the compiler a moment to finish writing before the runtime reads its files.
    restartTimer = setTimeout(startRuntime, 500);
}

let shellStarted = false;

/** Starts the shell on the first build. It restarts its own runtime whenever a later build lands. */
function buildForShell(summary) {
    if (shellStarted) {
        return;
    }

    if (Number(summary[1]) > 0 && !existsSync(runtimeEntry)) {
        fail('The runtime does not compile, so there is nothing to run. Fix the errors and start again.');
    }

    shellStarted = true;
    start(
        require('electron'),
        [root, options.workspace],
        { HTP_RENDERER_URL: origin, HTP_USER_DATA_DIR: dataDir, ...(options.mock ? { HTP_MOCK_MODEL: '1' } : {}) },
        'inherit',
    );
}

compiler.stdout.on('data', (chunk) => {
    // The watcher lists every file on each run; between builds only the summary matters.
    const summary = String(chunk).match(/Found (\d+) errors?\. Watching for file changes\./);

    if (summary) {
        console.log(summary[0]);
        (options.shell ? buildForShell : buildForBrowser)(summary);
    }
});
compiler.once('exit', (code) => {
    if (code !== 0 && !stopping) {
        fail(`The TypeScript compiler exited (code ${code}).`);
    }
});
