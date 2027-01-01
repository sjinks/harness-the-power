import { mkdirSync, readFileSync } from 'node:fs';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import { cors } from 'hono/cors';
import { type ServerType, serve } from '@hono/node-server';
import { type HonoBindings, type HonoVariables, MastraServer } from '@mastra/hono';
import { Mastra } from '@mastra/core/mastra';
import type { ProviderConfig } from '@mastra/core/llm';
import { SimpleAuth } from '@mastra/core/server';
import { MastraStorageExporter, Observability, SamplingStrategyType } from '@mastra/observability';
import { runMergerySession } from './mergery-session.js';
import {
    DEFAULT_MERGERY_ASSIGNMENT_PROMPT,
    MERGERY_INPUT_LIMIT,
    MERGERY_INSTRUCTIONS_LIMIT,
    MERGERY_MODES,
    MERGERY_SCRATCH_WORKSPACE,
} from '../shared/mergery.js';
import { AgentMemory } from './agent-memory.js';
import { A2aListener } from './a2a-listener.js';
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
import { OllamaGateway } from './models.js';
import { ScriptedMockGateway } from './mock-model.js';
import { VireonixGateway } from './gateways/vireonix.js';
import { ChatGptGateway } from './gateways/chatgpt.js';
import { ProviderApiKeyGateway } from './gateways/provider-api-keys.js';
import type { ChatGptAccess } from '../shared/chatgpt.js';
import { TelegramService } from './telegram.js';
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

    const settings = new SettingsStore(join(paths.dataDir, 'settings.json'));
    const modelCapabilities = new ModelCapabilitiesStore(join(paths.dataDir, 'models.json'), log);
    const ollama = new OllamaGateway();
    const vireonix = new VireonixGateway();
    const chatGpt = options.chatGptAccess
        ? new ChatGptGateway(options.chatGptAccess, (id) => modelCapabilities.current().get(id)?.reasoningEfforts)
        : undefined;
    const storage = new RuntimeStorage({
        id: 'htp-storage',
        path: join(paths.dataDir, 'htp.db'),
        telemetryPath: join(paths.dataDir, 'htp-telemetry.db'),
    });
    const testProviderCatalog: Record<string, ProviderConfig> | undefined =
        process.env.HTP_MOCK_MODEL === '1' && process.env.HTP_TEST_PROVIDER_CATALOG === '1'
            ? {
                  openai: {
                      name: 'OpenAI',
                      url: 'https://api.openai.com/v1',
                      apiKeyEnvVar: 'OPENAI_API_KEY',
                      apiKeyHeader: 'Authorization',
                      models: ['gpt-5.1'],
                      gateway: 'models.dev',
                  },
              }
            : undefined;
    // The scripted model exists for deterministic tests and demos; it is never registered otherwise.
    const gateways = [
        ollama,
        vireonix,
        new ProviderApiKeyGateway(options.providerApiKey ?? (() => undefined), testProviderCatalog),
        ...(chatGpt ? [chatGpt] : []),
        ...(process.env.HTP_MOCK_MODEL === '1' ? [new ScriptedMockGateway()] : []),
    ];
    const memory = new CompactionMemory(storage, settings, ollama, gateways, modelCapabilities);
    const appVersion = readAppVersion(paths.appRoot);
    // The routes close over this object before Mastra exists; the manager is attached right after.
    const services = {
        appVersion,
        paths,
        settings,
        modelCapabilities,
        ollama,
        log,
        providerApiKey: options.providerApiKey,
        agentMemory: new AgentMemory(storage, join(paths.dataDir, 'htp.db')),
    } as unknown as RuntimeServices;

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
            apiRoutes: createRoutes(services),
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
    app.post('/htp/mergery/reply', async (c) => {
        if (c.req.header('Authorization') !== `Bearer ${options.token}`) {
            return c.json({ error: 'Unauthorized' }, 401);
        }
        const payload = z
            .object({
                input: z.string().min(1).max(MERGERY_INPUT_LIMIT),
                conversationKey: z
                    .string()
                    .regex(/^[a-f0-9]{64}$/u)
                    .optional(),
                scratchKey: z
                    .string()
                    .regex(/^[a-f0-9]{64}$/u)
                    .optional(),
                workspacePath: z.string().max(8192).default(''),
                instructions: z.string().max(MERGERY_INSTRUCTIONS_LIMIT).default(''),
                globalInstructions: z.string().max(MERGERY_INSTRUCTIONS_LIMIT).default(''),
                assignmentPrompt: z.string().max(MERGERY_INSTRUCTIONS_LIMIT).default(DEFAULT_MERGERY_ASSIGNMENT_PROMPT),
                modelId: z.string().max(256).default(''),
                routerId: z.string().min(1).max(256).optional(),
                modeId: z.enum(MERGERY_MODES.map(({ id }) => id)).default('ask'),
            })
            .refine(({ routerId, modelId }) => !routerId || !modelId)
            .refine(
                ({ workspacePath, scratchKey }) => workspacePath !== MERGERY_SCRATCH_WORKSPACE || Boolean(scratchKey),
            )
            .safeParse(await c.req.json().catch(() => undefined));
        if (!payload.success) {
            log.warn('Invalid Mergery assignment', {
                issues: payload.error.issues.map(({ path, code }) => ({ path: path.map(String).join('.'), code })),
            });
            return c.json({ error: 'Invalid Mergery assignment settings.' }, 400);
        }
        let modelId = '';
        const { routerId } = payload.data;
        if (!routerId) {
            const catalog = await services.workspaces.models({ timeoutMs: 5000 });
            modelId = (payload.data.modelId || services.workspaces.defaultModel()) ?? '';
            if (!modelId) {
                return c.json({ error: 'Configure a default model first' }, 503);
            }
            if (!catalog.some(({ id, hasApiKey }) => id === modelId && hasApiKey)) {
                return c.json({ error: 'The selected model is unavailable' }, 422);
            }
        }
        let scratch;
        if (payload.data.workspacePath === MERGERY_SCRATCH_WORKSPACE) {
            try {
                const root = join(await realpath(paths.dataDir), 'mergery-scratch');
                const path = join(root, payload.data.scratchKey!);
                await mkdir(root, { recursive: true, mode: 0o700 });
                if (!(await lstat(root)).isDirectory() || (await realpath(root)) !== root) {
                    return c.json({ error: 'Mergery Scratch must be a directory in app storage' }, 424);
                }
                await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
                    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                        throw error;
                    }
                });
                if (!(await lstat(path)).isDirectory() || (await realpath(path)) !== path) {
                    return c.json({ error: 'Mergery Scratch must be a directory in app storage' }, 424);
                }
                scratch = await services.workspaces.open(path);
                if (scratch.path !== path) {
                    return c.json({ error: 'Mergery Scratch directory changed' }, 424);
                }
            } catch {
                return c.json({ error: 'Could not open Mergery Scratch' }, 424);
            }
        }
        return new Response(
            runMergerySession(
                services.workspaces,
                payload.data.input,
                {
                    workspacePath: payload.data.workspacePath,
                    modeId: payload.data.modeId,
                    instructions: payload.data.instructions,
                    globalInstructions: payload.data.globalInstructions,
                    assignmentPrompt: payload.data.assignmentPrompt,
                    modelId,
                    routerId,
                    conversationKey: payload.data.conversationKey,
                },
                c.req.raw.signal,
                scratch,
                log,
            ),
            { headers: { 'Content-Type': 'application/x-ndjson' } },
        );
    });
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
    await server.init();
    const http: ServerType = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: options.port ?? 0 });
    if (!http.listening) {
        await new Promise<void>((resolve) => {
            http.once('listening', resolve);
        });
    }
    const port = (http.address() as { port: number }).port;

    try {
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
        const initializedServices = services;
        initializedServices.mcp = mcp;
        services.workspaces = new WorkspaceManager({
            mastra,
            storage,
            memory,
            modelCapabilities,
            agentMemory: services.agentMemory,
            mcp,
            ollama,
            gateways,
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
        await services.workspaces.open(undefined, { backgroundMcp: true });
        const a2a = await A2aListener.createRecoverable({
            dataDir: paths.dataDir,
            workspaces: services.workspaces,
            log: log.child({ source: 'a2a' }),
        });
        initializedServices.a2a = a2a;
        services.telegram = new TelegramService(
            join(paths.dataDir, 'telegram.json'),
            services.workspaces,
            log.child({ source: 'telegram' }),
            options.telegramApiUrl,
        );
        void services.telegram.start();
        services.automations = new AutomationService(mastra, services.workspaces, log.child({ source: 'automations' }));
        services.automations.register();
        // Schedules only fire in a process whose background workers run.
        await mastra.startWorkers();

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
                try {
                    clearTimeout(initialTracePrune);
                    clearInterval(tracePruneInterval);
                    traceRetentionAbort.abort();
                    await tracePrune;
                    const failures: unknown[] = [];
                    // Stop protocol ingress and drain A2A persistence before tearing down its workspace dependency.
                    await services.a2a.close().catch((error: unknown) => failures.push(error));
                    await services.telegram.shutdown().catch((error: unknown) => failures.push(error));
                    await services.workspaces.shutdown().catch(() => undefined);
                    await mastra.shutdown().catch(() => undefined);
                    await new Promise<void>((resolve) => {
                        http.close(() => resolve());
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
        const started = services as Partial<RuntimeServices>;
        await cleanup(async () => started.a2a?.close());
        await cleanup(async () => started.telegram?.shutdown());
        await cleanup(async () => started.workspaces?.shutdown());
        await cleanup(() => mastra.shutdown());
        await cleanup(
            () =>
                new Promise<void>((resolve, reject) => {
                    http.close((closeError) => (closeError ? reject(closeError) : resolve()));
                    if ('closeAllConnections' in http) {
                        http.closeAllConnections();
                    }
                }),
        );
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
