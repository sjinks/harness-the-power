import { once } from 'node:events';
import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import type { A2aConfiguration, A2aSettingsView } from '../shared/a2a.js';
import { A2aService } from './a2a.js';
import { RouteError } from './util.js';

/** Owns the protocol-only loopback socket and serializes it with local administration. */
export class A2aListener {
    readonly #service: A2aService;
    #server?: Server;
    #url: string | null = null;
    #failure = false;
    #operation: Promise<unknown> = Promise.resolve();
    #closing?: Promise<void>;

    private constructor(service: A2aService) {
        this.#service = service;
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
        if (this.#closing) {
            return Promise.reject(new RouteError('A2A service is closing.', 503));
        }
        const operation = this.#operation.then(action);
        this.#operation = operation.catch(() => undefined);
        return operation;
    }

    #view(): A2aSettingsView {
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
        return this.#serialize(async () => this.#view());
    }

    public configure(input: A2aConfiguration): Promise<A2aSettingsView> {
        return this.#serialize(async () => {
            // Validate and persist through the service, never interpret unvalidated remote-binding fields.
            const previous = this.#service.status();
            await this.#service.configure(input);
            try {
                if (this.#service.status().enabled) {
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
                    await this.#service.configure({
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
        return this.#serialize(() => this.#service.publish(input));
    }

    public unpublish(id: string) {
        return this.#serialize(() => this.#service.unpublish(id));
    }

    public issueCaller(input: Parameters<A2aService['issueCaller']>[0]) {
        return this.#serialize(() => this.#service.issueCaller(input));
    }

    public revokeCaller(id: string) {
        return this.#serialize(() => this.#service.revokeCaller(id));
    }

    async #listen(): Promise<void> {
        const server = serve({
            hostname: '127.0.0.1',
            port: 0,
            // No Mastra router, runtime endpoints, or CORS middleware on this socket.
            fetch: (request) => {
                if (!this.#url || this.#closing || this.#failure) {
                    return new Response(null, { status: 503 });
                }
                return this.#service.handle(request);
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
            await this.#stop();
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
            try {
                await this.#stop();
            } finally {
                await this.#service.close();
            }
        });
        return this.#closing;
    }
}
