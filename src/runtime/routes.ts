import { existsSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ApiRoute } from '@mastra/core/server';
import { registerApiRoute } from '@mastra/core/server';
import type { Context } from 'hono';
import type {
    AppSettings,
    CreateScheduleRequest,
    CreateSessionRequest,
    Customizations,
    GitDiff,
    GitFileInfo,
    LspQuery,
    LspQueryResult,
    ModeInfo,
    RuntimeInfo,
    ScheduleInfo,
    SessionSummary,
    ToolListing,
} from '../shared/protocol.js';
import { collectFileContext } from './file-context.js';
import { dockerSandboxSettingsSchema } from './docker-sandboxes.js';
import { readMessageImages } from './chat-images.js';
import { createEntry, listDirectory, readFileContent, writeFileContent } from './files.js';
import { mutateEntry } from './file-mutations.js';
import { gitDiff, gitShow, gitStatus } from './git.js';
import { isLspServerAvailable } from './lsp-config.js';
import { runtimeEvents } from './events.js';
import { type RuntimeServices, editableRoots } from './services.js';
import { type OpenWorkspace, WorkspaceManager } from './workspaces.js';
import { RouteError, firstNonEmpty, isAllowedPath, isInside } from './util.js';
import type { ModelSelection } from '../shared/model-router.js';
import { isQueuedMessageId } from '../shared/queued-messages.js';
import { handoffDecisionSchema, handoffTarget } from './handoff.js';
import { saveModelRouter } from './model-router-editor.js';
import { ROUTER_CLASSIFIER_MODELS, eligibleModelRoutes } from './model-router.js';

import type { A2aCallerInput, A2aConfiguration, A2aPublicationInput } from '../shared/a2a.js';

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

/** The slice of a Hono context the handlers use. */
interface RouteContext {
    req: {
        param: (name: string) => string;
        query: (name: string) => string | undefined;
        json: () => Promise<unknown>;
        raw: Request;
    };
    json: (data: unknown, status?: number) => Response;
}

type Handler = (c: RouteContext) => Promise<Response>;

function asRouteContext(c: Context): RouteContext {
    return c as unknown as RouteContext;
}

function route(path: string, method: Method, handler: Handler): ApiRoute {
    return registerApiRoute(path, {
        method,
        handler: async (c: Context) => {
            try {
                return await handler(asRouteContext(c));
            } catch (error) {
                const status = error instanceof RouteError ? error.status : 500;
                let message: string;
                if (error instanceof RouteError) {
                    message = error.message;
                } else if (error instanceof Error) {
                    message = error.message;
                } else {
                    message = String(error);
                }
                return new Response(JSON.stringify({ error: message }), {
                    status,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
        },
    });
}

async function body<T extends object>(c: RouteContext): Promise<T> {
    const parsed = (await c.req.json().catch(() => undefined)) as T | undefined;
    if (!parsed || typeof parsed !== 'object') {
        throw new RouteError('Expected a JSON object in the request body', 400);
    }
    return parsed;
}

/** `undefined` for an absent or empty string, which is how a query parameter says "not given". */
function blankToUndefined(value: string | undefined): string | undefined {
    return value === undefined || value === '' ? undefined : value;
}

/** The workspace of a request, `undefined` when the query parameter is absent or empty. */
function queryWorkspace(c: RouteContext): string | undefined {
    return blankToUndefined(c.req.query('workspace'));
}

function workspaceOf(services: RuntimeServices, c: RouteContext): OpenWorkspace {
    const path = c.req.query('workspace');
    const workspace = path ? services.workspaces.find(path) : services.workspaces.quick();
    if (!workspace) {
        throw new RouteError(
            `Workspace is not open: ${path === undefined || path === '' ? '(quick chat)' : path}`,
            404,
        );
    }
    return workspace;
}

function editableFile(services: RuntimeServices, requested: string): string {
    if (!isAbsolute(requested)) {
        throw new RouteError('Expected an absolute path', 400);
    }
    const file = join(requested);
    if (!isAllowedPath(file, editableRoots(services))) {
        throw new RouteError('This path is outside the folders the harness may open', 403);
    }
    return file;
}

function workspaceFile(workspace: OpenWorkspace, relativePath: string): string {
    const file = join(workspace.path!, relativePath);
    if (!isInside(workspace.path!, file)) {
        throw new RouteError('This path is outside the workspace', 403);
    }
    return file;
}

function customizationView(
    services: RuntimeServices,
    workspace: OpenWorkspace,
    toolListing: ToolListing,
): Customizations {
    return {
        workspacePath: workspace.path ?? '',
        instructions: workspace.customizations.instructions.files.map(({ content: _content, ...info }) => info),
        skills: workspace.customizations.skills,
        agents: workspace.customizations.agents.map((agent) => {
            const handoffWarnings = agent.handoffs?.flatMap(({ label, agent: target }) =>
                handoffTarget(workspace.built.modes, target)
                    ? []
                    : [`Handoff “${label}” targets unavailable agent “${target}”.`],
            );
            return handoffWarnings?.length ? { ...agent, handoffWarnings } : agent;
        }),
        personalities: workspace.customizations.personalities.map(({ info }) => info),
        modelRouters: workspace.customizations.modelRouters,
        modelRouterIssues: workspace.customizations.modelRouterIssues,
        mcpServers: workspace.mcpServers.map((server) => {
            const config = workspace.mcpConfig.find((item) => item.name === server.name);
            return config?.disabledByUser ? { ...server, enabled: false, disabledByUser: true } : server;
        }),
        ...WorkspaceManager.hookView(workspace),
        toolListing,
        lspServers: workspace.lspServers.map((server) => {
            if (server.status === 'error') {
                return { ...server, status: 'error' as const };
            }
            const config = workspace.lspConfig?.find((candidate) => candidate.name === server.name);
            return {
                ...server,
                status:
                    config && isLspServerAvailable(config, workspace.path, services.paths.appRoot)
                        ? server.status
                        : ('unavailable' as const),
            };
        }),
    };
}

function modeInfos(workspace: OpenWorkspace): ModeInfo[] {
    const { modes } = workspace.built;
    const agents = new Map(workspace.customizations.agents.map((agent) => [agent.path, agent]));
    return modes.map((mode) => ({
        id: mode.id,
        name: mode.name ?? mode.id,
        description: mode.description ?? '',
        isDefault: mode.metadata?.default === true,
        kind: mode.metadata?.kind === 'custom-agent' ? 'custom-agent' : 'builtin',
        path: typeof mode.metadata?.path === 'string' ? mode.metadata.path : undefined,
        argumentHint: typeof mode.metadata?.argumentHint === 'string' ? mode.metadata.argumentHint : undefined,
        modelId: mode.defaultModelId,
        handoffs:
            typeof mode.metadata?.path === 'string'
                ? agents.get(mode.metadata.path)?.handoffs?.flatMap(({ agent, ...handoff }) => {
                      const target = handoffTarget(modes, agent);
                      return target ? [{ ...handoff, modeId: target.id }] : [];
                  })
                : undefined,
    }));
}

function renderHover(hover: unknown): string | null {
    if (!hover || typeof hover !== 'object') {
        return null;
    }
    const contents = (hover as { contents?: unknown }).contents;
    if (typeof contents === 'string') {
        return contents;
    }
    if (Array.isArray(contents)) {
        return contents
            .map((item) => {
                if (typeof item === 'string') {
                    return item;
                }
                const value = (item as { value?: unknown } | null | undefined)?.value;
                return typeof value === 'string' ? value : '';
            })
            .filter(Boolean)
            .join('\n\n');
    }
    const value = (contents as { value?: unknown } | null)?.value;
    return typeof value === 'string' ? value : null;
}

function toLocation(location: unknown): { path: string; line: number; character: number } | undefined {
    const record = location as
        | {
              uri?: string;
              targetUri?: string;
              range?: { start?: { line?: number; character?: number } };
              targetRange?: { start?: { line?: number; character?: number } };
          }
        | null
        | undefined;
    const uri = record?.uri ?? record?.targetUri;
    const start = (record?.range ?? record?.targetRange)?.start;
    if (typeof uri !== 'string' || typeof start?.line !== 'number' || typeof start.character !== 'number') {
        return undefined;
    }
    let path = uri;
    if (uri.startsWith('file:')) {
        try {
            path = fileURLToPath(uri);
        } catch {
            // Not a well-formed file URL: shown as written.
        }
    }
    return { path, line: start.line + 1, character: start.character + 1 };
}

/** Runs an editor language query through the workspace's Mastra LSP manager. */
async function runLspQuery(services: RuntimeServices, query: LspQuery): Promise<LspQueryResult> {
    const workspace = query.workspacePath ? services.workspaces.find(query.workspacePath) : undefined;
    const lsp = workspace?.built.workspace?.lsp;
    if (!workspace?.path || !lsp) {
        return { kind: 'error', message: 'No language servers are configured for this workspace.' };
    }
    const file = workspaceFile(workspace, query.path);
    if (query.kind === 'diagnostics') {
        try {
            const diagnostics = await lsp.getDiagnosticsMulti(file, query.content);
            return {
                kind: 'diagnostics',
                diagnostics: diagnostics.map((diagnostic) => ({
                    severity: diagnostic.severity,
                    message: diagnostic.message,
                    line: diagnostic.line,
                    character: diagnostic.character,
                    source: diagnostic.source,
                })),
            };
        } catch (error) {
            return { kind: 'error', message: error instanceof Error ? error.message : String(error) };
        }
    }
    const prepared = await lsp.prepareQuery(file);
    if (!prepared) {
        return { kind: 'error', message: `No language server handles ${basename(file)} files.` };
    }
    const position = { line: Math.max((query.line ?? 1) - 1, 0), character: Math.max((query.character ?? 1) - 1, 0) };
    try {
        prepared.client.notifyChange(file, query.content, Date.now());
        if (query.kind === 'hover') {
            return { kind: 'hover', hover: renderHover(await prepared.client.queryHover(prepared.uri, position)) };
        }
        const result: unknown =
            query.kind === 'definition'
                ? await prepared.client.queryDefinition(prepared.uri, position)
                : await prepared.client.queryImplementation(prepared.uri, position);
        let results;
        if (Array.isArray(result)) {
            results = result;
        } else {
            results = result ? [result] : [];
        }
        const locations = results
            .map(toLocation)
            .filter((location): location is NonNullable<typeof location> => location !== undefined);
        return { kind: query.kind, locations };
    } catch (error) {
        return { kind: 'error', message: error instanceof Error ? error.message : String(error) };
    } finally {
        prepared.client.notifyClose(file);
        prepared.release();
    }
}

function eventStream(request: Request): Response {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            const send = (event: unknown): void => {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
            };
            const unsubscribe = runtimeEvents.on(send);
            const heartbeat = setInterval(() => controller.enqueue(encoder.encode(': ping\n\n')), 25_000);
            send({ type: 'hello' });
            request.signal.addEventListener(
                'abort',
                () => {
                    clearInterval(heartbeat);
                    unsubscribe();
                    try {
                        controller.close();
                    } catch {
                        // The stream may already be closed.
                    }
                },
                { once: true },
            );
        },
    });
    return new Response(stream, {
        headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' },
    });
}

/** How long the bootstrap request waits for the model catalog, whose first load may have to download it. */
const BOOTSTRAP_MODEL_WAIT_MS = 5_000;

function capitalize(name: string): string {
    return name ? name.charAt(0).toUpperCase() + name.slice(1) : name;
}

/** Application routes under `/htp`. Mastra's own `/api` routes serve the agent-controller session stream. */
export function createRoutes(services: RuntimeServices): ApiRoute[] {
    const recentWorkspaces = (): string[] =>
        services.settings.get().recentWorkspaces.filter((path) => existsSync(path));

    return [
        route('/htp/bootstrap', 'GET', async (c) => {
            const models = await services.workspaces.models({ timeoutMs: BOOTSTRAP_MODEL_WAIT_MS });
            const providers = new Map<string, RuntimeInfo['providers'][number]>();
            for (const model of models) {
                if (model.hasApiKey && !providers.has(model.provider)) {
                    providers.set(model.provider, {
                        id: model.provider,
                        name: model.provider,
                        apiKeyEnvVar: model.apiKeyEnvVar,
                        configured: true,
                    });
                }
            }
            const ollama = await services.ollama.listModels();
            const info: RuntimeInfo = {
                name: 'harness-the-power',
                version: services.appVersion,
                pid: process.pid,
                dataDir: services.paths.dataDir,
                homeDir: services.paths.home,
                copilotHome: services.paths.copilotHome,
                userName: capitalize(userInfo().username),
                providers: [...providers.values()].sort((a, b) => a.id.localeCompare(b.id)),
                ollama: { url: services.ollama.baseUrl, reachable: ollama.reachable },
                workspaces: services.workspaces.list().map((workspace) => WorkspaceManager.info(workspace)),
                recentWorkspaces: recentWorkspaces(),
            };
            return c.json(info);
        }),

        route('/htp/settings', 'GET', async (c) => c.json(services.settings.get())),
        route('/htp/settings', 'PUT', async (c) => {
            const { expectedTemporaryDirectory, ...patch } = await body<
                Partial<AppSettings> & { expectedTemporaryDirectory?: string }
            >(c);
            const sandboxes = dockerSandboxSettingsSchema.safeParse(patch.dockerSandboxes);
            if (sandboxes.success) {
                services.workspaces.assertSandboxSettingsCanChange(sandboxes.data);
            }
            return c.json(services.settings.update(patch, expectedTemporaryDirectory));
        }),
        route('/htp/a2a', 'GET', async (c) => c.json(await services.a2a.status())),
        route('/htp/a2a', 'PUT', async (c) => c.json(await services.a2a.configure(await body<A2aConfiguration>(c)))),
        route('/htp/a2a/reset', 'POST', async (c) =>
            c.json(await services.a2a.resetStorage(await body<{ confirmation?: unknown }>(c))),
        ),
        route('/htp/a2a/publications', 'POST', async (c) =>
            c.json(await services.a2a.publish(await body<A2aPublicationInput>(c))),
        ),
        route('/htp/a2a/publications/:id', 'DELETE', async (c) =>
            c.json(await services.a2a.unpublish(c.req.param('id'))),
        ),
        route('/htp/a2a/callers', 'POST', async (c) =>
            c.json(await services.a2a.issueCaller(await body<A2aCallerInput>(c))),
        ),
        route('/htp/a2a/callers/:id', 'DELETE', async (c) =>
            c.json(await services.a2a.revokeCaller(c.req.param('id'))),
        ),
        route('/htp/settings/telegram', 'GET', async (c) => c.json(services.telegram.view())),
        route('/htp/settings/telegram', 'PUT', async (c) =>
            c.json(await services.telegram.configure(await body<object>(c))),
        ),
        route('/htp/settings/telegram/scratch-workspace', 'POST', async (c) =>
            c.json(modeInfos(await services.telegram.openScratchWorkspace())),
        ),

        route('/htp/workspaces/open', 'POST', async (c) => {
            const { path, trusted, backgroundMcp } = await body<{
                path?: string;
                trusted?: boolean;
                backgroundMcp?: boolean;
            }>(c);
            const workspace = await services.workspaces.open(path, { trusted, backgroundMcp });
            return c.json(WorkspaceManager.info(workspace));
        }),
        route('/htp/workspaces/close', 'POST', async (c) => {
            const { path } = await body<{ path: string }>(c);
            await services.workspaces.close(path);
            return c.json({ ok: true });
        }),
        route('/htp/workspaces/trust', 'POST', async (c) => {
            const { path, trusted } = await body<{ path: string; trusted: boolean }>(c);
            return c.json(WorkspaceManager.info(await services.workspaces.setTrusted(path, trusted)));
        }),
        route('/htp/workspaces/refresh', 'POST', async (c) => {
            const { path, force } = await body<{ path?: string; force?: boolean }>(c);
            const workspace = path ? services.workspaces.find(path) : services.workspaces.quick();
            if (!workspace) {
                throw new RouteError('Workspace is not open', 404);
            }
            return c.json({
                rebuilt: await services.workspaces.refresh(workspace, { force: force !== false }),
                info: WorkspaceManager.info(workspace),
            });
        }),

        route('/htp/settings/model-capabilities', 'GET', async (c) => c.json(services.modelCapabilities.read())),
        route('/htp/settings/model-capabilities', 'PUT', async (c) => {
            const { text, expectedText } = await body<{ text?: unknown; expectedText?: unknown }>(c);
            const saved = services.modelCapabilities.save(text, expectedText);
            runtimeEvents.emit({ type: 'models-changed' });
            return c.json(saved);
        }),
        route('/htp/models/selections', 'POST', async (c) => {
            const { modelId } = await body<{ modelId?: unknown }>(c);
            if (typeof modelId !== 'string' || !modelId.trim()) {
                throw new RouteError('Expected a model ID.', 400);
            }
            await services.workspaces.recordModelSelection(modelId);
            return c.json({ ok: true });
        }),
        route('/htp/models', 'GET', async (c) => {
            const workspace = workspaceOf(services, c);
            const models = await services.workspaces.models({ refresh: c.req.query('refresh') === '1' });
            return c.json({
                models,
                defaultModelId: services.workspaces.defaultModel(),
                modes: modeInfos(workspace),
                generation: workspace.generation,
            });
        }),

        route('/htp/customizations', 'GET', async (c) => {
            const workspace = workspaceOf(services, c);
            await services.workspaces.refresh(workspace);
            return c.json(customizationView(services, workspace, await services.workspaces.toolListing(workspace)));
        }),
        route('/htp/customizations/enabled', 'PUT', async (c) => {
            const workspace = workspaceOf(services, c);
            const { id, enabled } = await body<{ id: string; enabled: boolean }>(c);
            if (typeof id !== 'string' || typeof enabled !== 'boolean') {
                throw new RouteError('Expected a customization ID and an enabled checkbox value', 400);
            }
            const { instructions, skills, agents } = workspace.customizations;
            const items = [
                ...instructions.files,
                ...skills,
                ...agents,
                ...workspace.mcpConfig,
                ...workspace.lspServers,
                ...WorkspaceManager.hookView(workspace).hooks,
            ];
            if (!items.some((item) => item.toggleId === id)) {
                throw new RouteError('This customization cannot be changed here', 404);
            }
            await services.workspaces.setCustomizationEnabled(id, enabled);
            return c.json({ ok: true });
        }),

        route('/htp/sessions', 'GET', async (c) => {
            const sessions =
                c.req.query('all') === '1'
                    ? await services.workspaces.allSessions()
                    : await WorkspaceManager.sessions(workspaceOf(services, c));
            return c.json(sessions);
        }),
        route('/htp/sessions', 'POST', async (c) =>
            c.json(await services.workspaces.createSession(await body<CreateSessionRequest>(c))),
        ),
        route('/htp/sessions/:threadId', 'GET', async (c) => {
            const sessions = await WorkspaceManager.sessions(workspaceOf(services, c));
            const session = sessions.find((candidate) => candidate.id === c.req.param('threadId'));
            if (!session) {
                throw new RouteError('Session not found', 404);
            }
            return c.json(session satisfies SessionSummary);
        }),
        route('/htp/sessions/:threadId/resume', 'POST', async (c) => {
            const session = await WorkspaceManager.resume(workspaceOf(services, c), c.req.param('threadId'));
            if (!session) {
                throw new RouteError('Session not found', 404);
            }
            return c.json({ ok: true });
        }),
        route('/htp/sessions/:threadId/messages', 'POST', async (c) => {
            const { workspacePath, content, steer, queue, queuedMessageId, disabledTools, images } = await body<{
                workspacePath?: string;
                content: string;
                steer?: boolean;
                queue?: boolean;
                queuedMessageId?: string;
                disabledTools?: string[];
                images?: unknown;
            }>(c);
            if (typeof content !== 'string' || !content.trim()) {
                throw new RouteError('The message is empty', 400);
            }
            if (steer !== undefined && typeof steer !== 'boolean') {
                throw new RouteError('Expected a boolean steering option', 400);
            }
            if (queue !== undefined && typeof queue !== 'boolean') {
                throw new RouteError('Expected a boolean queue option', 400);
            }
            if (queue && steer) {
                throw new RouteError('A message cannot be both queued and steered', 400);
            }
            if (queuedMessageId !== undefined && ((!queue && !steer) || !isQueuedMessageId(queuedMessageId))) {
                throw new RouteError('Invalid queued message ID', 400);
            }
            if (
                disabledTools !== undefined &&
                (!Array.isArray(disabledTools) ||
                    disabledTools.some((name) => typeof name !== 'string' || !name.trim()))
            ) {
                throw new RouteError('Expected a list of disabled tool names', 400);
            }
            if (steer && queuedMessageId && disabledTools?.length) {
                throw new RouteError('A queued message keeps its original tool selection when steered', 400);
            }
            const attachments = readMessageImages(images);
            if (steer && queuedMessageId && attachments?.length) {
                throw new RouteError('A queued message keeps its original images when steered', 400);
            }
            await services.workspaces.sendMessage(
                workspacePath,
                c.req.param('threadId'),
                content,
                undefined,
                steer,
                true,
                queue,
                queuedMessageId,
                true,
                disabledTools,
                attachments,
            );
            return c.json({ ok: true });
        }),
        route('/htp/sessions/:threadId/handoff', 'POST', async (c) => {
            const parsed = handoffDecisionSchema.safeParse(await body<object>(c));
            if (!parsed.success) {
                throw new RouteError('Invalid handoff response.', 400);
            }
            const workspace = workspaceOf(services, c);
            await services.workspaces.sendMessage(
                workspace.path,
                c.req.param('threadId'),
                parsed.data,
                undefined,
                false,
                false,
                false,
                undefined,
                true,
            );
            return c.json({ ok: true });
        }),
        route('/htp/sessions/:threadId/queued-messages/:messageId', 'DELETE', async (c) => {
            const id = c.req.param('messageId');
            if (!isQueuedMessageId(id)) {
                throw new RouteError('Invalid queued message ID', 400);
            }
            await services.workspaces.cancelQueuedMessage(queryWorkspace(c), c.req.param('threadId'), id);
            return c.json({ ok: true });
        }),
        route('/htp/sessions/:threadId/queued-messages', 'GET', async (c) =>
            c.json(await services.workspaces.queuedMessages(workspaceOf(services, c), c.req.param('threadId'))),
        ),
        route('/htp/sessions/:threadId/reasoning', 'PUT', async (c) => {
            const { modelId, effort } = await body<{ modelId: string; effort: string | null }>(c);
            await services.workspaces.setReasoning(workspaceOf(services, c), c.req.param('threadId'), modelId, effort);
            return c.json({ ok: true });
        }),
        route('/htp/sessions/:threadId/sandbox', 'PUT', async (c) => {
            const { selection } = await body<{ selection: unknown }>(c);
            await services.workspaces.setChatSandbox(workspaceOf(services, c), c.req.param('threadId'), selection);
            return c.json({ ok: true });
        }),
        route('/htp/model-routers', 'POST', async (c) => {
            const path = saveModelRouter(services.paths, await body(c));
            return c.json({ path });
        }),
        route('/htp/model-routers', 'GET', async (c) => {
            const workspace = workspaceOf(services, c);
            await services.workspaces.refresh(workspace);
            const models = await services.workspaces.models();
            return c.json({
                routers: workspace.customizations.modelRouters,
                issues: [
                    ...workspace.customizations.modelRouterIssues,
                    ...workspace.customizations.modelRouters.flatMap(
                        (router) => eligibleModelRoutes(router, models).diagnostics,
                    ),
                ],
            });
        }),
        route('/htp/classifier-models', 'GET', async (c) =>
            c.json({
                models: ROUTER_CLASSIFIER_MODELS.map((model) => {
                    const envKey = {
                        'typesafe-ai': 'TYPESAFE_AI_API_KEY',
                        openai: 'OPENAI_API_KEY',
                        anthropic: 'ANTHROPIC_API_KEY',
                        google: 'GOOGLE_GENERATIVE_AI_API_KEY',
                    }[model.provider];
                    return {
                        ...model,
                        configured: Boolean(
                            firstNonEmpty(
                                services.providerApiKey?.(model.provider),
                                ...(model.provider === 'google'
                                    ? [process.env.GOOGLE_API_KEY, process.env.GOOGLE_GENERATIVE_AI_API_KEY]
                                    : [process.env[envKey]]),
                            ),
                        ),
                    };
                }),
            }),
        ),
        route('/htp/sessions/:threadId/selection', 'PUT', async (c) => {
            const { selection, implicit } = await body<{ selection: ModelSelection; implicit?: boolean }>(c);
            if (implicit !== undefined && typeof implicit !== 'boolean') {
                throw new RouteError('Expected a boolean implicit option', 400);
            }
            await services.workspaces.selectModel(workspaceOf(services, c), c.req.param('threadId'), selection, {
                implicit,
            });
            return c.json({ ok: true });
        }),
        route('/htp/sessions/:threadId/routing', 'GET', async (c) =>
            c.json(await services.workspaces.routing(workspaceOf(services, c), c.req.param('threadId'))),
        ),
        route('/htp/sessions/:threadId/run-status', 'GET', async (c) =>
            c.json(await services.workspaces.runStatus(workspaceOf(services, c), c.req.param('threadId'))),
        ),
        route('/htp/sessions/:threadId/continue', 'POST', async (c) => {
            const { stopId } = await body<{ stopId: unknown }>(c);
            if (typeof stopId !== 'string' || !stopId || stopId.length > 200) {
                throw new RouteError('Expected the current stop ID.', 400);
            }
            await services.workspaces.continueSession(workspaceOf(services, c), c.req.param('threadId'), stopId);
            return c.json({ ok: true });
        }),
        route('/htp/sessions/:threadId/abort', 'POST', async (c) => {
            await services.workspaces.abortSession(workspaceOf(services, c), c.req.param('threadId'));
            return c.json({ ok: true });
        }),
        route('/htp/sessions/:threadId/diagnostics', 'GET', async (c) =>
            c.json(
                await services.workspaces.sessionDiagnostics(
                    workspaceOf(services, c),
                    c.req.param('threadId'),
                    services.appVersion,
                ),
            ),
        ),
        route('/htp/sessions/:threadId/goal', 'GET', async (c) =>
            c.json(await services.workspaces.conversationGoal(workspaceOf(services, c), c.req.param('threadId'))),
        ),
        route('/htp/sessions/:threadId/goal', 'PUT', async (c) => {
            const { action, objective } = await body<{ action?: unknown; objective?: unknown }>(c);
            const workspace = workspaceOf(services, c);
            const threadId = c.req.param('threadId');
            if (action === 'pause' || action === 'resume' || action === 'clear') {
                return c.json(await services.workspaces.conversationGoal(workspace, threadId, { action }));
            }
            if (action !== 'set' && action !== 'edit') {
                throw new RouteError('Unknown goal action.', 400);
            }
            const text = typeof objective === 'string' ? objective.trim() : '';
            if (!text || text.length > 4000) {
                throw new RouteError('A goal must contain 1 to 4000 characters.', 400);
            }
            return c.json(await services.workspaces.conversationGoal(workspace, threadId, { action, objective: text }));
        }),
        route('/htp/sessions/:threadId/daybreak', 'POST', async (c) =>
            c.json(await services.workspaces.toggleDaybreak(workspaceOf(services, c), c.req.param('threadId'))),
        ),
        route('/htp/sessions/:threadId/system-prompt', 'GET', async (c) =>
            c.json(await services.workspaces.recordedSystemPrompt(workspaceOf(services, c), c.req.param('threadId'))),
        ),
        route('/htp/sessions/:threadId/context-window', 'GET', async (c) =>
            c.json(await services.workspaces.contextWindow(workspaceOf(services, c), c.req.param('threadId'))),
        ),
        route('/htp/sessions/:threadId/context', 'GET', async (c) =>
            c.json(await services.workspaces.contextSnapshot(workspaceOf(services, c), c.req.param('threadId'))),
        ),
        route('/htp/sessions/:threadId/compact', 'POST', async (c) =>
            c.json(
                await services.workspaces.summarizeConversation(
                    workspaceOf(services, c),
                    c.req.param('threadId'),
                    'compact',
                ),
            ),
        ),
        route('/htp/sessions/:threadId/recap', 'POST', async (c) =>
            c.json(
                await services.workspaces.summarizeConversation(
                    workspaceOf(services, c),
                    c.req.param('threadId'),
                    'recap',
                ),
            ),
        ),
        route('/htp/sessions/:threadId/title', 'PUT', async (c) => {
            const { title } = await body<{ title: string }>(c);
            if (typeof title !== 'string' || !title.trim()) {
                throw new RouteError('The title is empty.', 400);
            }
            await services.workspaces.renameSession(workspaceOf(services, c), c.req.param('threadId'), title.trim());
            return c.json({ ok: true });
        }),
        route('/htp/sessions/:threadId/done', 'POST', async (c) => {
            const { workspacePath, done } = await body<{ workspacePath?: string; done: boolean }>(c);
            await services.workspaces.markDone(workspacePath, c.req.param('threadId'), done);
            return c.json({ ok: true });
        }),
        route('/htp/sessions/:threadId/edits', 'GET', async (c) => {
            const edits = await services.workspaces.sessionEdits(queryWorkspace(c), c.req.param('threadId'));
            return c.json(edits satisfies GitFileInfo[]);
        }),
        route('/htp/sessions/:threadId/plan', 'GET', async (c) => {
            // A plan of a workspace lives in that workspace, under a path relative to it; a plan of a quick chat
            // lives in the runtime's data folder, under a path relative to that.
            const workspace = workspaceOf(services, c);
            const root = workspace.path ?? join(services.paths.dataDir, 'plans');
            const file = join(root, c.req.query('path') ?? '');
            if (!isInside(root, file) || !existsSync(file)) {
                throw new RouteError('Plan file not found', 404);
            }
            return c.json({ path: file, plan: readFileContent(file).content });
        }),
        route('/htp/sessions/:threadId', 'DELETE', async (c) => {
            const requestedPath = queryWorkspace(c);
            const workspacePath = requestedPath
                ? (services.workspaces.find(requestedPath)?.path ?? requestedPath)
                : undefined;
            const threadId = c.req.param('threadId');
            if (workspacePath) {
                await services.a2a.sessionDeleted(workspacePath, threadId);
            }
            await services.workspaces.deleteSession(requestedPath, threadId);
            return c.json({ ok: true });
        }),

        route('/htp/mcp/authenticate', 'POST', async (c) => {
            const { workspacePath, name } = await body<{ workspacePath?: string; name: string }>(c);
            // The browser round trip takes minutes; progress arrives on the event stream instead of this response.
            void services.mcp
                .authenticate(blankToUndefined(workspacePath), name, services.log)
                .catch((error: unknown) => {
                    services.log.warn('MCP sign-in failed', { server: name, error: String(error) });
                });
            return c.json({ started: true });
        }),
        route('/htp/mcp/lifecycle', 'POST', async (c) => {
            const { workspacePath, name, action } = await body<{
                workspacePath?: string;
                name: string;
                action: string;
            }>(c);
            const workspace = blankToUndefined(workspacePath);
            if (action === 'start') {
                await services.mcp.start(workspace, name, services.log);
            } else if (action === 'stop') {
                await services.mcp.stop(workspace, name);
            } else {
                throw new RouteError('Unknown MCP server action', 400);
            }
            return c.json({ ok: true });
        }),

        // Whether a path exists is a question with an answer, not a failed request: a missing file is what a caller
        // may be asking about, as before making a file.
        route('/htp/fs/exists', 'GET', async (c) => {
            const path = editableFile(services, c.req.query('path') ?? '');
            return c.json({ exists: existsSync(path) });
        }),
        route('/htp/fs/context', 'POST', async (c) => {
            const workspace = workspaceOf(services, c);
            if (!workspace.path) {
                throw new RouteError('Open a workspace before selecting file context.', 400);
            }
            const { paths } = await body<{ paths: unknown }>(c);
            return c.json(await collectFileContext(workspace.path, paths));
        }),
        route('/htp/fs/tree', 'GET', async (c) => {
            const directory = editableFile(services, c.req.query('path') ?? '');
            if (!existsSync(directory) || !statSync(directory).isDirectory()) {
                throw new RouteError('Folder not found', 404);
            }
            return c.json(listDirectory(directory, c.req.query('followSymlinks') !== 'false'));
        }),
        route('/htp/fs/read', 'GET', async (c) => {
            const file = editableFile(services, c.req.query('path') ?? '');
            if (!existsSync(file) || !statSync(file).isFile()) {
                throw new RouteError('File not found', 404);
            }
            return c.json(readFileContent(file));
        }),
        route('/htp/fs/write', 'PUT', async (c) => {
            const { path, content, encoding } = await body<{
                path: string;
                content: string;
                encoding?: 'utf8' | 'base64';
            }>(c);
            writeFileContent(editableFile(services, path), content, encoding ?? 'utf8');
            return c.json({ ok: true });
        }),
        route('/htp/fs/create', 'POST', async (c) => {
            const { path, type, content, createParents } = await body<{
                path: string;
                type: 'file' | 'directory';
                content?: string;
                createParents?: boolean;
            }>(c);
            const file = editableFile(services, path);
            try {
                createEntry(file, type, content, createParents);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
                    throw new RouteError('A file or folder already exists at this path', 409);
                }
                if ((error as NodeJS.ErrnoException).code === 'ENOENT' && createParents === false) {
                    throw new RouteError('The destination folder no longer exists', 404);
                }
                throw error;
            }
            return c.json({ ok: true });
        }),
        route('/htp/fs/delete', 'POST', async (c) => {
            const { path, tabs } = await body<{ path: string; tabs?: unknown }>(c);
            const result = mutateEntry(
                editableFile(services, path),
                undefined,
                services.workspaces.list().flatMap((workspace) => (workspace.path ? [workspace.path] : [])),
                tabs,
            );
            return c.json({ ok: true, ...result });
        }),
        route('/htp/fs/rename', 'POST', async (c) => {
            const { path, newPath, tabs } = await body<{ path: string; newPath: string; tabs?: unknown }>(c);
            const result = mutateEntry(
                editableFile(services, path),
                editableFile(services, newPath),
                services.workspaces.list().flatMap((workspace) => (workspace.path ? [workspace.path] : [])),
                tabs,
            );
            return c.json({ ok: true, ...result });
        }),

        route('/htp/git/status', 'GET', async (c) => {
            const workspace = workspaceOf(services, c);
            return c.json(workspace.path ? await gitStatus(workspace.path) : { isRepo: false, files: [] });
        }),
        route('/htp/git/diff', 'GET', async (c) => {
            const workspace = workspaceOf(services, c);
            const relativePath = c.req.query('path') ?? '';
            const root = workspace.path;
            if (!root) {
                throw new RouteError('This chat has no workspace', 400);
            }
            const file = workspaceFile(workspace, relativePath);
            const original = (await gitShow(root, 'HEAD', relativePath)) ?? '';
            const current = existsSync(file) && statSync(file).isFile() ? readFileContent(file) : undefined;
            const result: GitDiff = {
                original,
                modified: current?.encoding === 'utf8' ? current.content : '',
                diff: await gitDiff(root, relativePath, c.req.query('staged') === '1'),
            };
            return c.json(result);
        }),

        route('/htp/lsp/query', 'POST', async (c) => c.json(await runLspQuery(services, await body<LspQuery>(c)))),

        route('/htp/memories/owners', 'GET', async (c) =>
            c.json(await services.agentMemory.owners(workspaceOf(services, c).resourceId)),
        ),
        route('/htp/memories', 'GET', async (c) =>
            c.json({
                notes: await services.agentMemory.read(
                    workspaceOf(services, c).resourceId,
                    c.req.query('owner') ?? '["local"]',
                ),
            }),
        ),
        route('/htp/memories', 'PUT', async (c) => {
            const input = await body<{ key: string; value: string | null }>(c);
            return c.json({
                notes: await services.agentMemory.update(
                    workspaceOf(services, c).resourceId,
                    c.req.query('owner') ?? '["local"]',
                    input.key,
                    input.value,
                ),
            });
        }),
        route('/htp/memories', 'DELETE', async (c) =>
            c.json({
                notes: await services.agentMemory.clear(
                    workspaceOf(services, c).resourceId,
                    c.req.query('owner') ?? '["local"]',
                ),
            }),
        ),
        route('/htp/automations', 'GET', async (c) =>
            c.json((await services.automations.list()) satisfies ScheduleInfo[]),
        ),
        route('/htp/automations', 'POST', async (c) => {
            const request = await body<Partial<CreateScheduleRequest>>(c);
            const name = request.name?.trim() ?? '';
            const prompt = request.prompt?.trim() ?? '';
            if (!name) {
                throw new RouteError('Give the automation a name.', 400);
            }
            if (!prompt) {
                throw new RouteError('Describe what the automation should do.', 400);
            }
            if (!request.cron?.trim() && !request.runAt) {
                throw new RouteError('Say when it runs: a schedule, or a date and time.', 400);
            }
            try {
                return c.json(
                    await services.automations.create({
                        ...request,
                        name,
                        prompt,
                        cron: blankToUndefined(request.cron?.trim()),
                    }),
                );
            } catch (error) {
                // The schedule itself was refused, most often a schedule expression Mastra could not read.
                throw new RouteError(error instanceof Error ? error.message : String(error), 400);
            }
        }),
        route('/htp/automations/:id/pause', 'POST', async (c) => {
            await services.automations.pause(c.req.param('id'));
            return c.json({ ok: true });
        }),
        route('/htp/automations/:id/resume', 'POST', async (c) => {
            await services.automations.resume(c.req.param('id'));
            return c.json({ ok: true });
        }),
        route('/htp/automations/:id/run', 'POST', async (c) => {
            await services.automations.runNow(c.req.param('id'));
            return c.json({ ok: true });
        }),
        route('/htp/automations/:id', 'DELETE', async (c) => {
            await services.automations.remove(c.req.param('id'));
            return c.json({ ok: true });
        }),

        route('/htp/events', 'GET', async (c) => eventStream(c.req.raw)),
    ];
}
