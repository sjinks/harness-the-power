// Starts the built agent runtime as a child process, with the scripted model and an isolated data directory.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { EXTERNAL_FETCH_MARKER } from './guarded-fetch.mjs';
import { MastraClient } from '@mastra/client-js';

const TOKEN = 'test-token';
const fetchGuard = fileURLToPath(new URL('./runtime-fetch-guard.mjs', import.meta.url));
/** The scripted model reads the directive and leaves the rest of the text alone. */
export const MOCK_MODEL = 'mock/scripted';

export async function startRuntime({ env = {}, nodeArgs = [] } = {}) {
    const dataDir = mkdtempSync(join(tmpdir(), 'htp-test-data-'));
    const child = spawn(
        process.execPath,
        ['--import', fetchGuard, ...nodeArgs, join(process.cwd(), 'dist/runtime/main.js')],
        {
            env: {
                ...process.env,
                HTP_TOKEN: TOKEN,
                HTP_DATA_DIR: dataDir,
                HTP_APP_ROOT: process.cwd(),
                HTP_MOCK_MODEL: '1',
                HTP_TEST_PROVIDER_CATALOG: '1',
                MASTRA_OFFLINE: '1',
                OLLAMA_HOST: 'http://127.0.0.1:1',
                ...env,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
        },
    );
    const closed = new Promise((resolve) => child.once('close', resolve));
    let log = '';
    child.stdout.on('data', (chunk) => {
        log += chunk;
    });
    child.stderr.on('data', (chunk) => {
        log += chunk;
    });
    const port = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Runtime did not start.\n${log}`)), 30000);
        const onData = (chunk) => {
            const match = String(chunk).match(/"type":"ready".*"port":(\d+)/);

            if (match) {
                clearTimeout(timer);
                resolve(Number(match[1]));
            }

            if (String(chunk).includes('"type":"error"')) {
                clearTimeout(timer);
                reject(new Error(`Runtime failed to start.\n${log}`));
            }
        };

        child.stdout.on('data', onData);
        child.stderr.on('data', onData);
        child.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`Runtime exited with code ${code}.\n${log}`));
        });
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

    const call = async (method, path, body, { raw = false } = {}) => {
        const response = await fetch(`${baseUrl}${path}`, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await response.text();
        let parsed;

        try {
            parsed = text ? JSON.parse(text) : undefined;
        } catch {
            parsed = text;
        }

        return raw ? { status: response.status, body: parsed } : parsed;
    };
    const client = new MastraClient({ baseUrl, headers: { Authorization: `Bearer ${TOKEN}` }, retries: 0 });
    const stop = async () => {
        child.kill('SIGTERM');

        for (let attempt = 0; attempt < 40 && child.exitCode === null && child.signalCode === null; attempt += 1) {
            await delay(100);
        }

        if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
        }

        await closed;
        // The database of a run is of no use afterwards, and runs add up.
        rmSync(dataDir, { recursive: true, force: true });

        if (log.includes(EXTERNAL_FETCH_MARKER)) {
            throw new Error(
                log
                    .split('\n')
                    .filter((line) => line.includes(EXTERNAL_FETCH_MARKER))
                    .join('\n'),
            );
        }

        return log;
    };

    return {
        baseUrl,
        call,
        client,
        stop,
        dataDir,
        get log() {
            return log;
        },
    };
}

/** Subscribes to a session stream and resolves predicates against the events as they arrive. */
export function observe(client, controllerId, threadId) {
    const events = [];
    const waiters = new Set();
    let subscription;
    const ready = (async () => {
        const session = client.getAgentController(controllerId).session(threadId);
        subscription = await session.subscribe({
            onEvent: (event) => {
                events.push(event);
                for (const waiter of waiters) waiter(event);
            },
            reconnect: false,
            displayState: true,
        });
    })();
    const waitFor = async (predicate, { timeoutMs = 20000, label = 'event' } = {}) => {
        await ready;
        const existing = events.find(predicate);

        if (existing) {
            return existing;
        }

        return new Promise((resolve, reject) => {
            const finish = (error, event) => {
                clearTimeout(timer);
                waiters.delete(onEvent);
                if (error) reject(error);
                else resolve(event);
            };
            const onEvent = (event) => {
                try {
                    if (predicate(event)) finish(undefined, event);
                } catch (error) {
                    finish(error);
                }
            };
            const timer = setTimeout(() => {
                finish(
                    new Error(
                        `Timed out waiting for ${label}. Events: ${[...new Set(events.map((event) => event.type))].join(', ')}`,
                    ),
                );
            }, timeoutMs);

            waiters.add(onEvent);
        });
    };
    const close = () => subscription?.unsubscribe();

    return { events, waitFor, close };
}

export { delay };
