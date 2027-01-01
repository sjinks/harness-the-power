import type { ChatGptAccess } from '../shared/chatgpt.js';
import { startRuntime } from './runtime.js';

/** Messages exchanged with the Electron shell over the utility-process channel. */
export type RuntimeMessageToParent = { type: 'ready'; port: number; url: string } | { type: 'error'; message: string };

// Electron supplies this port only in a utility process. The standalone Node entry point has no port.
const parentPort = 'parentPort' in process ? process.parentPort : undefined;

function report(message: RuntimeMessageToParent): void {
    if (parentPort) {
        parentPort.postMessage(message);

        return;
    }

    process.stdout.write(`${JSON.stringify(message)}\n`);
}

/** Stray rejections are logged rather than allowed to take the whole runtime down. */
function installRejectionGuards(): void {
    process.on('unhandledRejection', (reason) => {
        console.error(
            `[htp] Unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`,
        );
    });
    process.on('uncaughtException', (error) => {
        console.error(`[htp] Uncaught exception: ${error.stack ?? error.message}`);
    });
}

installRejectionGuards();

let accessRequestId = 0;
let providerKeys = new Map<string, string>();
const accessRequests = new Map<number, (response: { access?: ChatGptAccess; error?: string }) => void>();

function requestChatGptAccess(): Promise<ChatGptAccess | undefined> {
    return new Promise((resolve, reject) => {
        accessRequestId += 1;
        const id = accessRequestId;
        const timer = setTimeout(() => {
            accessRequests.delete(id);
            reject(new Error('Timed out waiting for the ChatGPT session.'));
        }, 25_000);

        accessRequests.set(id, ({ access, error }) => {
            clearTimeout(timer);
            accessRequests.delete(id);

            if (error) {
                reject(new Error(error));
            } else {
                resolve(access);
            }
        });
        parentPort?.postMessage({ type: 'chatgpt-access', id });
    });
}

parentPort?.on('message', (event) => {
    const message = event.data as { type?: string; id?: number; access?: ChatGptAccess; error?: string } | undefined;

    if (message?.type === 'chatgpt-access-result' && typeof message.id === 'number') {
        accessRequests.get(message.id)?.(message);
    }
});

function configuredLogLevel(): 'debug' | 'warn' | 'info' {
    if (process.env.HTP_LOG_LEVEL === 'debug') {
        return 'debug';
    }

    return process.env.HTP_LOG_LEVEL === 'warn' ? 'warn' : 'info';
}

const runtime = await startRuntime({
    token: process.env.HTP_TOKEN ?? 'dev-token',
    rendererOrigin: process.env.HTP_RENDERER_ORIGIN ?? 'http://localhost:5173',
    port: process.env.HTP_PORT ? Number(process.env.HTP_PORT) : undefined,
    dataDir: process.env.HTP_DATA_DIR,
    appRoot: process.env.HTP_APP_ROOT,
    logLevel: configuredLogLevel(),
    chatGptAccess: parentPort ? requestChatGptAccess : undefined,
    providerApiKey: parentPort ? (provider) => providerKeys.get(provider) : undefined,
}).catch((error: unknown) => {
    report({ type: 'error', message: error instanceof Error ? (error.stack ?? error.message) : String(error) });
    process.exit(1);
});

report({ type: 'ready', port: runtime.port, url: runtime.url });

let shuttingDown = false;

function shutdownAndExit(): void {
    if (shuttingDown) {
        return;
    }

    shuttingDown = true;
    void runtime.shutdown().then(
        () => process.exit(0),
        (error: unknown) => {
            console.error('[htp] Runtime shutdown failed:', error);
            process.exit(1);
        },
    );
}

parentPort?.on('message', (event) => {
    const message = event.data as { type?: string; keys?: Record<string, string> } | undefined;
    const type = message?.type;

    if (type === 'shutdown') {
        shutdownAndExit();
    } else if (type === 'chatgpt-changed') {
        runtime.refreshChatGptModels();
    } else if (type === 'provider-keys' && message?.keys) {
        providerKeys = new Map(Object.entries(message.keys));
        runtime.refreshProviderModels();
    }
});
// ParentPort extends EventEmitter but documents only the message event. Keep disconnect
// compatibility for EventEmitter-based embedders; it is not a promised Electron parent-loss
// notification. Normal Electron shutdown uses the message above, and standalone uses signals.
const lifecyclePort: NodeJS.EventEmitter | undefined = parentPort;
lifecyclePort?.once('disconnect', shutdownAndExit);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
        shutdownAndExit();
    });
}
