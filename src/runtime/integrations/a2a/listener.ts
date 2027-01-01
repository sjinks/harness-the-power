import { once } from 'node:events';
import { mkdtemp, rename } from 'node:fs/promises';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { inspect } from 'node:util';
import { serve } from '@hono/node-server';
import type { A2aConfiguration, A2aSettingsView } from '../../../shared/a2a.js';
import { A2aService } from './service.js';
import { A2A_LIMITS } from './ledger.js';
import { RouteError } from '../../util.js';

/** Owns the protocol-only loopback socket and serializes it with local administration. */
export class A2aListener {
    #service?: A2aService;
    readonly #options?: Parameters<typeof A2aService.create>[0];
    #server?: Server;
    #url: string | null = null;
    #failure = false;
    #operation: Promise<unknown> = Promise.resolve();
    #closing?: Promise<void>;

    private constructor(service?: A2aService, options?: Parameters<typeof A2aService.create>[0]) {
        this.#service = service;
        this.#options = options;
    }

    /** Keep local settings available when the optional protocol cannot initialize. Configure retries recovery. */
    public static async createRecoverable(options: Parameters<typeof A2aService.create>[0]): Promise<A2aListener> {
        try {
            return await A2aListener.create(options);
        } catch (error) {
            options.log?.error(
                'A2A storage is unavailable, even if A2A was disabled. Conversation deletion is blocked until storage is repaired or explicitly reset in A2A settings.',
                {
                    error: inspect(error),
                },
            );
            const listener = new A2aListener(undefined, options);
            listener.#failure = true;

            return listener;
        }
    }

    #requireService(): A2aService {
        if (!this.#service) {
            throw new RouteError('A2A is unavailable. Repair its storage and retry A2A settings.', 503);
        }

        return this.#service;
    }

    public static async create(options: Parameters<typeof A2aService.create>[0]): Promise<A2aListener> {
        const service = await A2aService.create(options);
        const listener = new A2aListener(service);

        try {
            if (service.status().enabled) {
                await listener.#listen();
            }

            return listener;
        } catch (error) {
            try {
                await listener.close();
            } catch (cleanupError) {
                throw new AggregateError([error, cleanupError], 'A2A listener startup and cleanup failed.', {
                    cause: cleanupError,
                });
            }

            throw error;
        }
    }

    #serialize<T>(action: () => Promise<T>): Promise<T> {
        if (this.#closing !== undefined) {
            return Promise.reject(new RouteError('A2A service is closing.', 503));
        }

        const operation = this.#operation.then(action);
        this.#operation = operation.catch(() => undefined);

        return operation;
    }

    /** Await durable task redaction before acknowledging local conversation deletion. */
    public sessionDeleted(workspacePath: string, sessionId: string): Promise<void> {
        return this.#serialize(async () => {
            if (!this.#service) {
                throw new RouteError('A2A task storage is unavailable; deletion redaction was not acknowledged.', 503);
            }

            await this.#service.sessionDeleted(workspacePath, sessionId);
        });
    }

    #view(): A2aSettingsView {
        if (!this.#service) {
            return {
                enabled: false,
                requireAuthentication: true,
                status: 'error',
                loopbackOnly: true,
                anonymousIdentity: null,
                publications: [],
                callers: [],
                limits: { ...A2A_LIMITS },
                url: null,
                storageUnavailable: true,
            };
        }

        const status = this.#service.status();

        return {
            ...status,
            loopbackOnly: true,
            anonymousIdentity: status.anonymousIdentity ? { ...status.anonymousIdentity, shared: true } : null,
            status: this.#failure ? 'error' : status.status,
            url: this.#url,
        };
    }

    public status(): Promise<A2aSettingsView> {
        return this.#serialize(() => Promise.resolve(this.#view()));
    }

    public resetStorage(input: { confirmation?: unknown }): Promise<A2aSettingsView> {
        return this.#serialize(async () => {
            if (input.confirmation !== 'RESET A2A STORAGE') {
                throw new RouteError('Explicit A2A storage reset confirmation is required.', 400);
            }

            if (this.#service || !this.#options) {
                throw new RouteError('Only unavailable A2A storage can be reset.', 409);
            }

            try {
                const dataDir = this.#options.dataDir;
                const archive = await mkdtemp(join(dataDir, 'a2a-reset-'));

                // Keep the original database in place until every sidecar is quarantined.
                // Recovery must never create a fresh database alongside stale WAL state.
                for (const filename of ['a2a.db-wal', 'a2a.db-shm', 'a2a.db']) {
                    try {
                        await rename(join(dataDir, filename), join(archive, filename));
                    } catch (error) {
                        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
                            throw error;
                        }
                    }
                }

                this.#service = await A2aService.create(this.#options);
                this.#failure = false;
            } catch (error) {
                this.#options.log?.error('Confirmed A2A storage reset failed; local deletion remains blocked.', {
                    error: inspect(error),
                });

                throw new RouteError('A2A storage reset failed. Inspect storage and retry recovery.', 503);
            }

            return this.#view();
        });
    }

    public configure(input: A2aConfiguration): Promise<A2aSettingsView> {
        return this.#serialize(async () => {
            if (!this.#service && this.#options) {
                try {
                    this.#service = await A2aService.create(this.#options);
                } catch (error) {
                    this.#options.log?.error('A2A recovery failed; repair its storage before retrying.', {
                        error: inspect(error),
                    });

                    throw new RouteError('A2A is unavailable. Repair its storage and retry A2A settings.', 503);
                }
            }

            // Validate and persist through the service, never interpret unvalidated remote-binding fields.
            const service = this.#requireService();
            const previous = service.status();
            await service.configure(input);

            try {
                if (service.status().enabled) {
                    if (!this.#server || this.#failure) {
                        await this.#stop();
                        await this.#listen();
                    }
                } else {
                    await this.#stop();
                    this.#failure = false;
                }
            } catch (error) {
                this.#failure = true;

                // A failed bind must not leave an acknowledged enabled configuration without a listener.
                try {
                    await service.configure({
                        enabled: false,
                        requireAuthentication: previous.requireAuthentication,
                    });
                } catch (rollbackError) {
                    throw new AggregateError([error, rollbackError], 'A2A listener change and rollback failed.', {
                        cause: rollbackError,
                    });
                }

                throw error;
            }

            return this.#view();
        });
    }

    public publish(input: Parameters<A2aService['publish']>[0]) {
        return this.#serialize(() => this.#requireService().publish(input));
    }

    public unpublish(id: string) {
        return this.#serialize(() => this.#requireService().unpublish(id));
    }

    public issueCaller(input: Parameters<A2aService['issueCaller']>[0]) {
        return this.#serialize(() => this.#requireService().issueCaller(input));
    }

    public revokeCaller(id: string) {
        return this.#serialize(() => this.#requireService().revokeCaller(id));
    }

    async #listen(): Promise<void> {
        const server = serve({
            hostname: '127.0.0.1',
            port: 0,
            // No Mastra router, runtime endpoints, or CORS middleware on this socket.
            fetch: (request) => {
                if (!this.#url || this.#closing !== undefined || this.#failure) {
                    return new Response(null, { status: 503 });
                }

                return this.#requireService().handle(request);
            },
        }) as Server;

        this.#server = server;
        server.on('error', () => {
            this.#failure = true;
            this.#url = null;
        });

        try {
            if (!server.listening) {
                await once(server, 'listening');
            }

            const address = server.address();

            if (!address || typeof address === 'string') {
                throw new Error('A2A listener has no TCP address.');
            }

            this.#failure = false;
            this.#url = `http://127.0.0.1:${address.port}`;
        } catch (error) {
            try {
                await this.#stop();
            } catch (cleanupError) {
                throw new AggregateError([error, cleanupError], 'A2A listen and socket cleanup failed.', {
                    cause: cleanupError,
                });
            }

            throw error;
        }
    }

    async #stop(): Promise<void> {
        const server = this.#server;
        this.#url = null;

        if (!server) {
            return;
        }

        await new Promise<void>((resolve, reject) => {
            server.close((error) => {
                if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
                    reject(error);
                } else {
                    resolve();
                }
            });
            // Bound shutdown even for idle keep-alive sockets and slow request bodies.
            server.closeAllConnections();
        });
        this.#server = undefined;
    }

    public close(): Promise<void> {
        this.#closing ??= this.#operation.then(async () => {
            const failures: unknown[] = [];

            try {
                await this.#stop();
            } catch (error) {
                failures.push(error);
            }

            try {
                await this.#service?.close();
            } catch (error) {
                failures.push(error);
            }

            if (failures.length > 1) {
                throw new AggregateError(failures, 'A2A socket and service cleanup failed.', { cause: failures[0] });
            }

            if (failures.length === 1) {
                throw failures[0];
            }
        });

        return this.#closing;
    }
}
