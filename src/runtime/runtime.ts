import { once } from 'node:events';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import { cors } from 'hono/cors';
import { type ServerType, serve } from '@hono/node-server';
import { type HonoBindings, type HonoVariables, MastraServer } from '@mastra/hono';
import { Mastra } from '@mastra/core/mastra';
import { SimpleAuth } from '@mastra/core/server';
import { MastraStorageExporter, Observability, SamplingStrategyType } from '@mastra/observability';
import { softwareFactoryWorkflowPlugin } from './plugins/software-factory.js';
import { WorkflowRegistry } from './workflows/registry.js';
import { WorkflowService } from './workflows/service.js';
import { AgentMemory } from './agent-memory.js';
import { AutomationService } from './automations.js';
import { CompactionMemory } from './compaction.js';
import { ModelCapabilitiesStore } from './model-capabilities.js';
import { runtimeEvents } from './events.js';
import { loadEnvFile } from './env.js';
import { type LogLevel, type Logger, createLogger, setLogLevel } from './log.js';
import { createMastraLogger } from './logger-adapter.js';
import { McpManager, openInBrowser } from './mcp.js';
import { loadMcpServers } from './mcp-config.js';
import { ModelUsageStore } from './model-usage.js';
import { type RuntimePaths, resolvePaths } from './paths.js';
import { createRoutes } from './routes.js';
import { SettingsStore } from './settings.js';
import { RuntimeStorage } from './storage.js';
import type { RuntimeServices } from './services.js';
import { WorkspaceManager } from './workspaces.js';
import { createBuiltinGateways } from './gateways/builtins.js';
import { createA2aConnector } from './plugins/a2a.js';
import { collectConnectorSessionHooks } from './plugins/connectors.js';
import { createMergeryConnector } from './plugins/mergery.js';
import { createTelegramConnector } from './plugins/telegram.js';
import { createBuiltinSandboxBackends } from './sandbox-backends/builtins.js';
import type { ChatGptAccess } from '../shared/chatgpt.js';
import { RouteError } from './util.js';
import { type DiagnosticAttachmentRoot, initializeDiagnosticAttachmentRoot } from './session-diagnostics.js';
import { DEFAULT_TRACE_RETENTION_DAYS } from '../shared/protocol.js';

export interface RuntimeOptions {
    /** Shared secret every request must present as a bearer token. */
    token: string;
    rendererOrigin: string;
    port?: number;
    dataDir?: string;
    appRoot?: string;
    logLevel?: LogLevel;
    chatGptAccess?: () => Promise<ChatGptAccess | undefined>;
    providerApiKey?: (provider: string) => string | undefined;
    telegramApiUrl?: string;
    /** Isolate external model discovery in runtime fixtures. */
    testProviderCatalogEnabled?: boolean;
}

export interface RunningRuntime {
    url: string;
    port: number;
    paths: RuntimePaths;
    log: Logger;
    mastra: Mastra;
    services: RuntimeServices;
    refreshChatGptModels: () => void;
    refreshProviderModels: () => void;
    shutdown: () => Promise<void>;
}

function readAppVersion(appRoot: string): string {
    try {
        const parsed: unknown = JSON.parse(readFileSync(join(appRoot, 'package.json'), 'utf8'));
        const version = (parsed as { version?: unknown }).version;

        return typeof version === 'string' ? version : '0.0.0';
    } catch {
        return '0.0.0';
    }
}

async function startInitializedRuntime(
    options: RuntimeOptions,
    paths: RuntimePaths,
    log: Logger,
    diagnosticAttachmentRoot: DiagnosticAttachmentRoot,
): Promise<RunningRuntime> {
    loadEnvFile(join(paths.appRoot, '.env'));
    loadEnvFile(join(paths.dataDir, '.env'));

    // Routes are registered before the controller registry exists. Publish a complete, typed service
    // object only after startup, and make it unavailable again before shutdown begins.
    let readyServices: RuntimeServices | undefined;
    const getServices = (): RuntimeServices => {
        if (!readyServices) {
            throw new RouteError('Runtime is starting or stopping.', 503);
        }

        return readyServices;
    };

    // Connector composition may reject invalid registrations. Complete it before
    // allocating storage, Mastra, or any other runtime-owned service.
    const mergery = createMergeryConnector({
        token: options.token,
        dataDir: paths.dataDir,
        log,
        getWorkspaces: () => getServices().workspaces,
    });
    const a2aConnector = createA2aConnector({
        dataDir: paths.dataDir,
        log: log.child({ source: 'a2a' }),
    });
    const telegramConnector = createTelegramConnector({
        dataDir: paths.dataDir,
        log: log.child({ source: 'telegram' }),
        apiUrl: options.telegramApiUrl,
    });
    const channelSessionHooks = collectConnectorSessionHooks([mergery, a2aConnector, telegramConnector]);
    const connectorRoutes = [
        ...a2aConnector.administrationRoutes(() => getServices().a2a),
        ...telegramConnector.administrationRoutes(() => getServices().telegram),
    ];

    const settings = new SettingsStore(join(paths.dataDir, 'settings.json'));
    const modelCapabilities = new ModelCapabilitiesStore(join(paths.dataDir, 'models.json'), log);
    const testProviderCatalogEnabled =
        options.testProviderCatalogEnabled ?? process.env.HTP_TEST_PROVIDER_CATALOG === '1';
    const { ollama, chatGpt, gateways } = createBuiltinGateways({
        chatGptAccess: options.chatGptAccess,
        providerApiKey: options.providerApiKey,
        reasoningOverride: (id) => modelCapabilities.current().get(id)?.reasoningEfforts,
        mockModel: process.env.HTP_MOCK_MODEL === '1',
        testProviderCatalogEnabled,
    });
    const storage = new RuntimeStorage({
        id: 'htp-storage',
        path: join(paths.dataDir, 'htp.db'),
        telemetryPath: join(paths.dataDir, 'htp-telemetry.db'),
    });
    const memory = new CompactionMemory(
        storage,
        settings,
        ollama,
        gateways,
        modelCapabilities,
        !testProviderCatalogEnabled,
    );
    const appVersion = readAppVersion(paths.appRoot);
    const agentMemory = new AgentMemory(storage, join(paths.dataDir, 'htp.db'));
    let startedWorkspaces: WorkspaceManager | undefined;
    let startedWorkflows: WorkflowService | undefined;

    const mastra = new Mastra({
        storage,
        logger: createMastraLogger(log.child({ source: 'mastra' })),
        observability: new Observability({
            configs: {
                local: {
                    serviceName: 'harness-the-power',
                    sampling: {
                        type: SamplingStrategyType.CUSTOM,
                        sampler: () => settings.get().conversationTracing === true,
                    },
                    exporters: [new MastraStorageExporter({ maxBatchWaitMs: 1000 })],
                    logging: { enabled: false },
                },
            },
        }),
        gateways: Object.fromEntries(gateways.map((gateway) => [gateway.id, gateway])),
        server: {
            auth: new SimpleAuth({
                tokens: { [options.token]: { id: 'local-user', name: 'Local user' } },
                protected: ['/api/', '/htp/'],
            }),
            apiRoutes: createRoutes(getServices, connectorRoutes),
            handleShutdownSignals: false,
        },
    });

    const app = new Hono<{ Bindings: HonoBindings; Variables: HonoVariables }>();
    // Native Mastra A2A must never bypass HtP publication, ownership, and caller checks.
    // Register directly before MastraServer.init(): configured middleware skips framework-public routes.
    app.use('*', async (c, next) => {
        let path: string;

        try {
            path = decodeURIComponent(c.req.path);
        } catch {
            return c.json({ error: 'Not found' }, 404);
        }

        if (/^\/api\/(?:a2a|\.well-known)(?:\/|$)/u.test(path)) {
            return c.json({ error: 'Not found' }, 404);
        }

        return next();
    });
    // The renderer and the runtime have different origins, so every route answers preflights for the renderer only.
    app.use(
        '*',
        cors({
            origin: (origin) => (origin === options.rendererOrigin ? origin : ''),
            allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
            allowHeaders: ['Content-Type', 'Authorization', 'x-mastra-client-type', 'x-mastra-client-version'],
            maxAge: 3600,
        }),
    );
    // Allow renderer CORS preflights above, but require the runtime token for every administrative operation.
    app.use('*', async (c, next) => {
        const path = decodeURIComponent(c.req.path);

        if (/^\/htp\/a2a(?:\/|$)/u.test(path) && c.req.header('Authorization') !== `Bearer ${options.token}`) {
            return c.json({ error: 'Unauthorized' }, 401);
        }

        return next();
    });
    // The listener must bind before MCP can compute its OAuth redirect URL. Do not serve
    // native or application routes against a partially constructed runtime.
    app.use('*', async (c, next) => {
        if (!readyServices) {
            return c.json({ error: 'Runtime is starting or stopping.' }, 503);
        }

        return next();
    });
    app.post('/htp/mergery/reply', mergery.reply);
    // Keep SDK model switches on the same serialized path as the chat picker.
    // This middleware precedes Mastra's routes, so authenticate it explicitly.
    app.use('/api/agent-controller/:controllerId/sessions/:sessionId/*', async (c, next) => {
        const action = c.req.path.split('/').at(-1);

        if (
            c.req.method !== 'POST' ||
            !['model', 'abort', 'mode', 'messages', 'steer', 'follow-up'].includes(action ?? '')
        ) {
            return next();
        }

        if (c.req.header('Authorization') !== `Bearer ${options.token}`) {
            return c.json({ error: 'Unauthorized' }, 401);
        }

        try {
            const services = getServices();
            const controllerId = c.req.param('controllerId');
            const info = services.workspaces.list().find((item) => item.controllerId === controllerId);
            const workspace = info ? services.workspaces.find(info.path) : services.workspaces.quick();

            if (workspace?.controllerId !== controllerId) {
                throw new RouteError('Workspace not found', 404);
            }

            const sessionId = c.req.param('sessionId');
            const active = await workspace.built.controller.getSession(sessionId);
            const threadId = active?.thread.getId() ?? sessionId;

            if (action === 'abort') {
                services.workspaces.abortRouting(threadId);
                await next();

                return c.res;
            }

            if (action === 'mode') {
                if (services.workspaces.isRouting(threadId)) {
                    return c.json({ error: 'Wait for model routing to finish.' }, 409);
                }

                await next();

                return c.res;
            }

            if (action !== 'model') {
                if (services.workspaces.isRouting(threadId)) {
                    return c.json(
                        { error: 'Wait for the current model selection or message dispatch to finish.' },
                        409,
                    );
                }

                const routing = await services.workspaces.routing(workspace, threadId);

                if (routing.selection?.kind === 'router') {
                    return c.json(
                        { error: 'Send routed chat messages through /htp/sessions/:threadId/messages.' },
                        409,
                    );
                }

                await next();

                return c.res;
            }

            const data = await c.req.json<{ modelId?: unknown; thinkingLevel?: unknown }>();

            if (typeof data.modelId !== 'string') {
                throw new RouteError('Expected a concrete model ID', 400);
            }

            const thinking = z
                .enum(['off', 'low', 'medium', 'high', 'xhigh', 'max'])
                .optional()
                .safeParse(data.thinkingLevel);

            if (!thinking.success) {
                throw new RouteError('Invalid thinking level', 400);
            }

            await services.workspaces.selectModel(
                workspace,
                threadId,
                { kind: 'model', modelId: data.modelId },
                { thinkingLevel: thinking.data },
            );

            return c.json({ ok: true });
        } catch (error) {
            return c.json(
                { error: error instanceof Error ? error.message : String(error) },
                error instanceof RouteError ? (error.status as 400 | 404 | 409) : 500,
            );
        }
    });
    const server = new MastraServer({ app, mastra });
    let http: ServerType | undefined;

    try {
        await server.init();
        const listener = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: options.port ?? 0 });
        http = listener;

        if (!listener.listening) {
            await once(listener, 'listening');
        }

        const address = listener.address();

        if (!address || typeof address === 'string') {
            throw new Error('Runtime HTTP listener did not bind a TCP port.');
        }

        const port = address.port;
        const mcp = new McpManager({
            oauthRedirectUrl: `http://127.0.0.1:${port}/oauth/callback`,
            tokenDir: join(paths.dataDir, 'mcp-oauth'),
            legacyWorkspacePaths: (config) => {
                const { recentWorkspaces, trustedWorkspaces } = settings.get();

                return [...new Set([...recentWorkspaces, ...trustedWorkspaces])].filter((workspaceRoot) => {
                    try {
                        const { servers, errors } = loadMcpServers({
                            workspaceRoot,
                            dataDir: paths.dataDir,
                            copilotHome: paths.copilotHome,
                            variables: process.env,
                            trusted: false,
                        });

                        return (
                            errors.length === 0 &&
                            servers.some(
                                (server) =>
                                    server.name === config.name &&
                                    server.scope === 'user' &&
                                    server.sourceFile === config.sourceFile,
                            )
                        );
                    } catch {
                        return false;
                    }
                });
            },
            appVersion,
            onAuthUrl: (url) => {
                openInBrowser(url);
                runtimeEvents.emit({
                    type: 'log',
                    level: 'info',
                    message: `Sign in to the MCP server in your browser: ${url}`,
                });
            },
        });
        const workspaces = new WorkspaceManager({
            mastra,
            channelSessionHooks,
            storage,
            memory,
            modelCapabilities,
            agentMemory,
            mcp,
            ollama,
            gateways,
            sandboxBackends: createBuiltinSandboxBackends(),
            // Mastra adds its own live gateways (including Netlify) unless explicitly disabled.
            includeDefaultGateways: !testProviderCatalogEnabled,
            modelDisplayName: chatGpt && ((modelId) => chatGpt.displayName(modelId)),
            providerApiKey: options.providerApiKey,
            settings,
            modelUsage: new ModelUsageStore(join(paths.dataDir, 'model-usage.json')),
            appRoot: paths.appRoot,
            dataDir: paths.dataDir,
            diagnosticAttachmentRoot,
            copilotHome: paths.copilotHome,
            home: paths.home,
            appVersion,
            log,
        });

        startedWorkspaces = workspaces;
        await workspaces.open(undefined, { backgroundMcp: true });
        const workflows = await WorkflowService.open(
            paths.dataDir,
            new WorkflowRegistry([softwareFactoryWorkflowPlugin]),
            workspaces,
            log.child({ source: 'workflows' }),
        );

        startedWorkflows = workflows;
        const a2a = await a2aConnector.start(workspaces);
        const telegram = await telegramConnector.start(workspaces);
        const automations = new AutomationService(mastra, workspaces, log.child({ source: 'automations' }));
        automations.register();
        // Schedules only fire in a process whose background workers run.
        await mastra.startWorkers();
        const services: RuntimeServices = {
            appVersion,
            paths,
            settings,
            modelCapabilities,
            mcp,
            ollama,
            log,
            providerApiKey: options.providerApiKey,
            workspaces,
            automations,
            workflows,
            agentMemory,
            telegram,
            a2a,
        };

        const traceRetentionAbort = new AbortController();
        let tracePrune: Promise<void> | undefined;
        const pruneTraces = (): void => {
            tracePrune ??= storage
                .flushDeletedTelemetry()
                .catch((error: unknown) =>
                    log.warn('Could not delete conversation telemetry', { error: String(error) }),
                )
                .then(() =>
                    storage.prune({
                        retention: {
                            observability: {
                                spans: {
                                    maxAge: `${settings.get().traceRetentionDays ?? DEFAULT_TRACE_RETENTION_DAYS}d`,
                                    batchSize: 200,
                                },
                            },
                        },
                        maxBatches: 10,
                        pauseMs: 100,
                        signal: traceRetentionAbort.signal,
                    }),
                )
                .then(() => undefined)
                .catch((error: unknown) => log.warn('Could not apply trace retention', { error: String(error) }))
                .finally(() => {
                    tracePrune = undefined;
                });
        };
        const initialTracePrune = setTimeout(pruneTraces, 0).unref();
        const tracePruneInterval = setInterval(pruneTraces, 60_000).unref();

        let closing: Promise<void> | undefined;
        const shutdown = (): Promise<void> => {
            closing ??= (async () => {
                readyServices = undefined;

                try {
                    clearTimeout(initialTracePrune);
                    clearInterval(tracePruneInterval);
                    traceRetentionAbort.abort();
                    await tracePrune;
                    const failures: unknown[] = [];
                    // Stop protocol ingress and drain A2A persistence before tearing down its workspace dependency.
                    await a2aConnector.close().catch((error: unknown) => failures.push(error));
                    await telegramConnector.close().catch((error: unknown) => failures.push(error));
                    await workflows.close().catch((error: unknown) => failures.push(error));
                    await services.workspaces.shutdown().catch(() => undefined);
                    await mastra.shutdown().catch(() => undefined);
                    await new Promise<void>((resolve) => {
                        listener.close(() => resolve());

                        // Services are already stopped; active SSE/keep-alive clients must not prevent exit.
                        if ('closeAllConnections' in listener) {
                            listener.closeAllConnections();
                        }
                    });
                    log.info('Runtime stopped');

                    if (failures.length) {
                        throw new AggregateError(failures, 'Runtime service shutdown failed.');
                    }
                } finally {
                    await diagnosticAttachmentRoot.handle?.close();
                }
            })();

            return closing;
        };

        readyServices = services;
        log.info('Runtime listening', { port, dataDir: paths.dataDir });

        const refreshProviderModels = (): void => {
            void services.workspaces.models({ refresh: true });
        };
        const refreshChatGptModels = (): void => {
            chatGpt?.invalidate();
            refreshProviderModels();
        };

        return {
            url: `http://127.0.0.1:${port}`,
            port,
            paths,
            log,
            mastra,
            services,
            shutdown,
            refreshChatGptModels,
            refreshProviderModels,
        };
    } catch (error) {
        const failures: unknown[] = [error];
        const cleanup = async (action: () => Promise<unknown>): Promise<void> => {
            try {
                await action();
            } catch (cleanupError) {
                failures.push(cleanupError);
            }
        };

        readyServices = undefined;
        await cleanup(() => a2aConnector.close());
        await cleanup(() => telegramConnector.close());
        await cleanup(async () => startedWorkflows?.close());
        await cleanup(async () => startedWorkspaces?.shutdown());
        await cleanup(() => mastra.shutdown());
        const listener = http;

        if (listener?.listening) {
            await cleanup(
                () =>
                    new Promise<void>((resolve, reject) => {
                        listener.close((closeError) => (closeError ? reject(closeError) : resolve()));

                        if ('closeAllConnections' in listener) {
                            listener.closeAllConnections();
                        }
                    }),
            );
        }

        if (failures.length > 1) {
            throw new AggregateError(failures, 'Runtime startup and cleanup failed.', { cause: error });
        }

        throw error;
    }
}

/**
 * The agent runtime: one Mastra instance with storage, memory and one AgentController per workspace, served over
 * HTTP on loopback. It has no Electron dependency, so it also runs headless for tests and CLI use.
 */
export async function startRuntime(options: RuntimeOptions): Promise<RunningRuntime> {
    if (options.logLevel) {
        setLogLevel(options.logLevel);
    }

    const log = createLogger('runtime');
    const paths = options.dataDir
        ? { ...resolvePaths(), dataDir: options.dataDir, appRoot: options.appRoot ?? resolvePaths().appRoot }
        : resolvePaths();

    if (options.appRoot) {
        paths.appRoot = options.appRoot;
    }

    mkdirSync(paths.dataDir, { recursive: true });
    const diagnosticAttachmentRoot = await initializeDiagnosticAttachmentRoot(paths.dataDir);

    try {
        return await startInitializedRuntime(options, paths, log, diagnosticAttachmentRoot);
    } catch (error) {
        await diagnosticAttachmentRoot.handle?.close();

        throw error;
    }
}
