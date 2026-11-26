import { startRuntime } from './runtime.js';

/** Messages exchanged with the Electron shell over the utility-process channel. */
export type RuntimeMessageToParent = { type: 'ready'; port: number; url: string } | { type: 'error'; message: string };

interface ParentPort {
    postMessage(message: unknown): void;
    on(event: 'message', listener: (event: { data: unknown }) => void): unknown;
    once(event: 'disconnect', listener: () => void): unknown;
}

function report(message: RuntimeMessageToParent): void {
    const parentPort = (process as unknown as { parentPort?: ParentPort }).parentPort;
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

const runtime = await startRuntime({
    token: process.env.HTP_TOKEN ?? 'dev-token',
    rendererOrigin: process.env.HTP_RENDERER_ORIGIN ?? 'http://localhost:5173',
    port: process.env.HTP_PORT ? Number(process.env.HTP_PORT) : undefined,
    dataDir: process.env.HTP_DATA_DIR,
    appRoot: process.env.HTP_APP_ROOT,
    logLevel: process.env.HTP_LOG_LEVEL === 'debug' ? 'debug' : process.env.HTP_LOG_LEVEL === 'warn' ? 'warn' : 'info',
}).catch((error: unknown) => {
    report({ type: 'error', message: error instanceof Error ? (error.stack ?? error.message) : String(error) });
    process.exit(1);
});

report({ type: 'ready', port: runtime.port, url: runtime.url });

const parentPort = (process as unknown as { parentPort?: ParentPort }).parentPort;
parentPort?.on('message', (event) => {
    if ((event.data as { type?: string })?.type === 'shutdown') {
        void runtime.shutdown().then(() => process.exit(0));
    }
});
parentPort?.once('disconnect', () => {
    void runtime.shutdown().then(() => process.exit(0));
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
        void runtime.shutdown().then(() => process.exit(0));
    });
}
