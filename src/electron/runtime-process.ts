import { type UtilityProcess, utilityProcess } from 'electron';
import { type WriteStream, createWriteStream, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { finished } from 'node:stream/promises';
import type { ChatGptAccess } from '../shared/chatgpt.js';
import { createLogger } from '../runtime/log.js';

export interface RuntimeReady {
    type: 'ready';
    url: string;
    port: number;
    token: string;
    generation: number;
}

export type RuntimeState =
    | RuntimeReady
    | ({ type: 'starting' } & Partial<Omit<RuntimeReady, 'type'>>)
    | ({ type: 'restarting'; reason: string } & Partial<Omit<RuntimeReady, 'type'>>)
    | ({ type: 'stopped'; reason: string } & Partial<Omit<RuntimeReady, 'type'>>);

/** A dropped runtime is restarted with increasing delays, capped so a crashing runtime cannot spin. */
const RESTART_DELAYS_MS = [500, 1_500, 4_000, 10_000];

function isReady(message: unknown): message is RuntimeReady {
    const candidate = message as Partial<RuntimeReady> | undefined;

    return candidate?.type === 'ready' && typeof candidate.url === 'string';
}

/**
 * Runs the Mastra runtime in an Electron utility process. The shell only owns the lifecycle and a log file;
 * everything about agents happens in the child, so a failing model call or tool can never block the window.
 */
export class RuntimeHost {
    readonly #entry: string;
    readonly #env: NodeJS.ProcessEnv;
    readonly #logFile: string;
    readonly #chatGptAccess: () => Promise<ChatGptAccess | undefined>;
    #child: UtilityProcess | undefined;
    #providerKeys: Record<string, string> = {};
    #log: WriteStream | undefined;
    readonly #logger = createLogger('electron');
    #generation = 0;
    #restarts = 0;
    #restartTimer: NodeJS.Timeout | undefined;
    #retiring: Promise<void> | undefined;
    #stoppedByUser = false;
    readonly #listeners = new Set<(state: RuntimeState) => void>();

    public constructor(options: {
        entry: string;
        env: NodeJS.ProcessEnv;
        logFile: string;
        chatGptAccess: () => Promise<ChatGptAccess | undefined>;
    }) {
        this.#entry = options.entry;
        this.#env = options.env;
        this.#logFile = options.logFile;
        this.#chatGptAccess = options.chatGptAccess;
    }

    public get generation(): number {
        return this.#generation;
    }

    public onState(listener: (state: RuntimeState) => void): () => void {
        this.#listeners.add(listener);

        return () => this.#listeners.delete(listener);
    }

    #emit(state: RuntimeState): void {
        for (const listener of this.#listeners) {
            try {
                listener(state);
            } catch (error) {
                this.#logger.error('Runtime state listener failed', { error: String(error) });
            }
        }
    }

    public start(): void {
        this.#stoppedByUser = false;
        this.#spawn();
    }

    public chatGptChanged(): void {
        this.#child?.postMessage({ type: 'chatgpt-changed' });
    }

    public setProviderKeys(keys: Record<string, string>): void {
        this.#providerKeys = keys;
        this.#child?.postMessage({ type: 'provider-keys', keys });
    }

    async #replyWithChatGptAccess(child: UtilityProcess, id: number): Promise<void> {
        const result = await this.#chatGptAccess().then(
            (access) => ({ access }),
            () => ({ error: 'Could not access the ChatGPT session. Check the account in Settings.' }),
        );

        if (child === this.#child) {
            child.postMessage({ type: 'chatgpt-access-result', id, ...result });
        }
    }

    public writeLog(line: string | Buffer): void {
        if (!this.#log) {
            mkdirSync(dirname(this.#logFile), { recursive: true });
            this.#log = createWriteStream(this.#logFile, { flags: 'a' });
            this.#log.on('error', () => this.#logger.warn('Could not write the runtime log'));
        }

        if (!this.#log.writableEnded) {
            this.#log.write(line);
        }
    }

    #spawn(): void {
        const token = randomBytes(24).toString('hex');
        this.#generation += 1;
        const generation = this.#generation;
        this.writeLog(`\n===== runtime start ${new Date().toISOString()} =====\n`);
        this.#logger.info('Starting runtime', { generation });
        const env: NodeJS.ProcessEnv = { ...this.#env, HTP_TOKEN: token, HTP_PORT: '0' };
        // A utility process inherits flags meant for the main process otherwise.
        delete env.ELECTRON_RUN_AS_NODE;
        const child = utilityProcess.fork(this.#entry, [], {
            env,
            stdio: 'pipe',
            serviceName: 'harness-the-power-runtime',
        });

        this.#child = child;
        this.#emit({ type: this.#restarts > 0 ? 'restarting' : 'starting', reason: 'restart' });
        const log = this.#log;
        const pipe = (chunk: Buffer | string): void => {
            if (log && !log.writableEnded) {
                log.write(chunk);
            }
        };

        child.stdout?.on('data', pipe);
        child.stderr?.on('data', pipe);
        child.on('message', (message: unknown) => {
            const request = message as { type?: unknown; id?: unknown } | undefined;

            if (child === this.#child && request?.type === 'chatgpt-access' && typeof request.id === 'number') {
                void this.#replyWithChatGptAccess(child, request.id);

                return;
            }

            if (!isReady(message) || generation !== this.#generation) {
                return;
            }

            const ready: RuntimeReady = { ...message, token };

            if (Object.keys(this.#providerKeys).length > 0) {
                child.postMessage({ type: 'provider-keys', keys: this.#providerKeys });
            }

            this.#restarts = 0;
            this.#emit(ready);
        });
        child.on('exit', (code) => {
            pipe(`===== runtime exit code=${code} =====\n`);

            if (child !== this.#child) {
                return;
            }

            this.#child = undefined;

            if (this.#stoppedByUser) {
                this.#emit({ type: 'stopped', reason: `Runtime exited (code ${code})`, generation });

                return;
            }

            const delay = RESTART_DELAYS_MS[Math.min(this.#restarts, RESTART_DELAYS_MS.length - 1)];
            this.#restarts += 1;
            this.#emit({
                type: 'restarting',
                reason: `Runtime exited unexpectedly (code ${code}); restarting`,
                generation,
            });
            this.#logger.warn('Runtime exited; restarting', { code, delayMs: delay, restart: this.#restarts });
            this.#restartTimer = setTimeout(() => this.#spawn(), delay);
        });
    }

    /** Replaces the running runtime with a new process, for example after its code was rebuilt. */
    public restart(reason: string): void {
        const child = this.#child;

        if (!child) {
            return;
        }

        this.#child = undefined;
        this.#emit({ type: 'restarting', reason, generation: this.#generation });
        void this.#retire(child).then(() => {
            if (!this.#stoppedByUser) {
                this.#spawn();
            }
        });
    }

    #retire(child: UtilityProcess): Promise<void> {
        // Electron can emit exit before all piped output has been read, and clears the stream properties after exit.
        const drained = Promise.all(
            [child.stdout, child.stderr]
                .filter((stream) => stream !== null)
                .map((stream) =>
                    finished(stream, { readable: true, writable: false, cleanup: true }).catch((error: unknown) =>
                        this.#logger.warn('Could not drain runtime output during shutdown', { error: String(error) }),
                    ),
                ),
        );
        const retiring = new Promise<void>((resolve) => {
            const killer = setTimeout(() => {
                this.#logger.warn('Runtime shutdown timed out; terminating the process');
                child.kill();
                resolve();
            }, 15_000);

            child.once('exit', () => {
                void drained.then(() => {
                    clearTimeout(killer);
                    resolve();
                });
            });
            child.postMessage({ type: 'shutdown' });
        });

        this.#retiring = retiring;
        void retiring.then(() => {
            if (this.#retiring === retiring) {
                this.#retiring = undefined;
            }
        });

        return retiring;
    }

    /** Stops the runtime and leaves it stopped; call `start()` to run it again. */
    public async stop(): Promise<void> {
        this.#stoppedByUser = true;

        if (this.#restartTimer) {
            clearTimeout(this.#restartTimer);
            this.#restartTimer = undefined;
        }

        const child = this.#child;
        this.#child = undefined;

        if (child) {
            await this.#retire(child);
        } else {
            await this.#retiring;
        }

        const log = this.#log;

        if (log) {
            this.#log = undefined;
            const flushed = finished(log, { cleanup: true });
            log.end();
            await flushed.catch(() => this.#logger.warn('Could not flush the runtime log during shutdown'));
        }
    }
}
