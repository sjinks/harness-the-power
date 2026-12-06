import { createHash, randomUUID } from 'node:crypto';
import { existsSync, unwatchFile, watchFile } from 'node:fs';
import { mkdir, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { ToolsInput } from '@mastra/core/agent';
import type { AgentController, AvailableModel, CustomAvailableModel, Session } from '@mastra/core/agent-controller';
import type { Mastra } from '@mastra/core/mastra';
import type { MastraModelGatewayInterface } from '@mastra/core/llm';
import { SpanType } from '@mastra/core/observability';
import type { MastraCompositeStore } from '@mastra/core/storage';
import type {
    ConversationGoal,
    CreateSessionRequest,
    GitFileInfo,
    GoalAction,
    HookInfo,
    HookIssue,
    LspServerInfo,
    McpServerInfo,
    ModelInfo,
    PermissionPreset,
    RecordedSystemMessage,
    SessionStatus,
    SessionSummary,
    ToolListing,
    WorkspaceInfo,
} from '../shared/protocol.js';
import { type CustomizationSnapshot, discoverCustomizations } from './customizations/index.js';
import { type HookConfig, emptyHookSet, hookInfos } from './customizations/hooks.js';
import { customizationToggle } from './customizations/preferences.js';
import { type BuiltController, buildController, pickDefaultModel } from './controller.js';
import type { CompactionMemory } from './compaction.js';
import type { AgentMemory } from './agent-memory.js';
import { HookRuntime, HookSessions } from './hook-events.js';
import { type TranscriptMessage, transcriptLines } from './hook-transcript.js';
import { runtimeEvents } from './events.js';
import { loadEnvFile, unloadEnvFile } from './env.js';
import { gitBranch, gitIsRepo, gitStatus } from './git.js';
import { type LspServerConfig, loadLspServers, toMastraLspConfig } from './lsp-config.js';
import type { Logger } from './log.js';
import type { McpManager } from './mcp.js';
import { type McpServerConfig, loadMcpServers } from './mcp-config.js';
import type { ModelUsageStore } from './model-usage.js';
import type { OllamaGateway } from './models.js';
import { REASONING_SETTING, reasoningEfforts, reasoningSelection, validateEffort } from './reasoning.js';
import { supportsDaybreakBlue } from '../shared/daybreak.js';
import { DAYBREAK_SETTING } from './daybreak.js';
import { providerApiKeyName } from './gateways/provider-api-keys.js';
import type { SettingsStore } from './settings.js';
import { TOOL, createToolCategoryResolver, permissionRulesFor } from './tools.js';
import { listTools } from './tool-listing.js';
import { RouteError, WAITING_FOR_TRUST, displayRelative, firstNonEmpty, loadDotEnv, trimToSnippet } from './util.js';

export const QUICK_CONTROLLER_ID = 'quick';

/** Tools whose successful calls change the workspace and therefore count as a session's edits. */
const EDIT_TOOLS = new Set<string>([TOOL.writeFile, TOOL.editFile, TOOL.deletePath, TOOL.mkdir, TOOL.applyPatch]);

/** How long the app waits at shutdown for the `sessionEnd` hooks of its sessions. */
const SHUTDOWN_HOOK_GRACE_MS = 1500;
const MCP_CONFIG_WATCH_MS = 750;

/** Length of the title derived from a session's first message. */
const TITLE_SNIPPET_LENGTH = 80;

type Variables = Record<string, string | undefined>;

type CatalogModel = (AvailableModel | CustomAvailableModel) &
    Pick<ModelInfo, 'displayName' | 'reasoningEfforts' | 'apiKeyProviderName'>;

const CATALOG_WAIT_MS = 8_000;
/** Shape of a model id that names its provider, such as `ollama/qwen3:8b`. */
const AVAILABLE_ID_PATTERN = /^[\w.-]+\/[\w:.-]+$/;

export interface OpenWorkspace {
    /** Resolved workspace folder; `undefined` for quick chats without a workspace. */
    path?: string;
    name: string;
    controllerId: string;
    /** Mastra memory resource that owns the workspace's threads. */
    resourceId: string;
    built: BuiltController;
    customizations: CustomizationSnapshot;
    mcpConfig: McpServerConfig[];
    mcpServers: McpServerInfo[];
    mcpTools: ToolsInput;
    /** JSON of the MCP configuration the current connections were built from. */
    mcpFingerprint: string;
    lspServers: LspServerInfo[];
    lspConfig?: LspServerConfig[];
    isGitRepo: boolean;
    branch?: string;
    /** Runs the Copilot hooks of the workspace's sessions; replaced together with the controller. */
    hooks: HookRuntime;
    /**
     * The listing of {@link WorkspaceManager.toolListing} for the current controller: `undefined` until one has
     * been made, and after one that failed.
     */
    toolListing?: ToolListing;
    /** What the hooks know about each session. It outlives the controller, so a rebuild does not replay a session. */
    hookSessions: HookSessions;
    /**
     * Whether the folder is trusted. Until it is, nothing the folder defines runs in this process: its MCP servers,
     * its language servers and hooks, and the variables of its `.env` file.
     */
    trusted: boolean;
    /** What the folder defines that waits for trust; empty once it is trusted. */
    trustReasons: string[];
    /** The folder's `.env` file as last applied to the environment, so that it can be taken back. */
    envFile?: { mtimeMs: number; applied: Record<string, string> };
    /** Changes whenever files or settings that shape the controller change. */
    fingerprint: string;
    /** True when a rebuild was deferred because a run was active. */
    stale: boolean;
    /** Bumped whenever the controller is replaced; clients resubscribe when it changes. */
    generation: number;
    unsubscribers: (() => void)[];
}

export interface WorkspaceManagerOptions {
    mastra: Mastra;
    storage: MastraCompositeStore;
    memory: CompactionMemory;
    agentMemory: AgentMemory;
    mcp: McpManager;
    ollama: OllamaGateway;
    gateways: MastraModelGatewayInterface[];
    modelDisplayName?: (id: string) => string | undefined;
    settings: SettingsStore;
    modelUsage: ModelUsageStore;
    appRoot: string;
    /** Folder of the runtime's own data; quick chats keep their plans here, having no workspace. */
    dataDir: string;
    copilotHome: string;
    home: string;
    appVersion: string;
    log: Logger;
}

function controllerIdFor(path: string): string {
    return `ws-${createHash('sha256').update(path).digest('hex').slice(0, 12)}`;
}

function keyFor(path: string | undefined): string {
    return path ? controllerIdFor(path) : QUICK_CONTROLLER_ID;
}

function sessionStatus(session: Session<HarnessStateLike>): SessionStatus {
    if (session.run.isRunning()) {
        return 'running';
    }
    return session.approval.isArmed() || session.suspensions.hasPending() ? 'needs-input' : 'idle';
}

interface HarnessStateLike {
    permissionRules?: unknown;
}

/** File paths touched by a tool call, including the files named inside an `apply_patch` payload. */
export function pathsOfEdit(toolName: string, args: unknown): string[] {
    if (!args || typeof args !== 'object') {
        return [];
    }
    const record = args as Record<string, unknown>;
    if (typeof record.path === 'string') {
        return [record.path];
    }
    if (toolName === TOOL.applyPatch && typeof record.patch === 'string') {
        return record.patch
            .split('\n')
            .filter((line) => /^\*\*\* (Add|Update|Delete) File: /.test(line))
            .map((line) => line.replace(/^\*\*\* (Add|Update|Delete) File: /, ''));
    }
    return [];
}

/**
 * Owns one AgentController per open workspace. A workspace's controller is rebuilt whenever its customizations,
 * MCP servers or LSP servers change, which is what picks up edits to AGENTS.md, skills or agent files.
 */
export class WorkspaceManager {
    readonly #conversationCommands = new Set<string>();
    readonly #options: WorkspaceManagerOptions;
    readonly #open = new Map<string, OpenWorkspace>();
    readonly #opening = new Map<string, Promise<OpenWorkspace>>();
    readonly #refreshes = new WeakMap<OpenWorkspace, Promise<boolean>>();
    #notifySessions: NodeJS.Timeout | undefined;
    #modelCatalog: CatalogModel[] = [];
    #catalogLoad: Promise<CatalogModel[]> | undefined;
    #catalogGeneration = 0;
    readonly #stopMcpConfigWatch: () => void;
    readonly #stopMcpToolWatch: () => void;

    constructor(options: WorkspaceManagerOptions) {
        this.#options = options;
        // A subagent is built with the Code Mode tool or without it, so switching Code Mode rebuilds the controllers.
        let codeMode = options.settings.get().codeMode === true;
        options.settings.onChange((settings) => {
            const next = settings.codeMode === true;
            if (next !== codeMode) {
                codeMode = next;
                void this.#codeModeChanged();
            }
        });
        const config = join(options.dataDir, 'mcp-config.json');
        // Watch the file path so first-time creation and editors that save by renaming are both picked up.
        const changed = (): void => {
            const workspaces = [...this.#all(), ...this.#opening.values()];
            for (const workspace of workspaces) {
                void Promise.resolve(workspace)
                    .then((ready) => this.refresh(ready))
                    .catch((error: unknown) =>
                        options.log.warn('Could not reload MCP configuration', { error: String(error) }),
                    );
            }
        };
        watchFile(config, { interval: MCP_CONFIG_WATCH_MS, persistent: false }, changed);
        this.#stopMcpConfigWatch = () => unwatchFile(config, changed);
        this.#stopMcpToolWatch = options.mcp.onToolsChanged((path) => {
            const workspace = this.find(path) ?? this.#opening.get(keyFor(path));
            void Promise.resolve(workspace)
                .then((ready) => ready && this.refresh(ready, { force: true }))
                .catch((error: unknown) => options.log.warn('Could not reload MCP tools', { error: String(error) }));
        });
    }

    /** Rebuilds every controller for Code Mode being switched on or off. One with a run going waits for its end. */
    async #codeModeChanged(): Promise<void> {
        for (const workspace of this.#all()) {
            await this.refresh(workspace, { force: true });
        }
        runtimeEvents.emit({ type: 'workspaces-changed' });
    }

    /** The controller for chats that are not tied to a folder: user instructions and user skills only. */
    quick(): OpenWorkspace | undefined {
        return this.#open.get(QUICK_CONTROLLER_ID);
    }

    find(path?: string): OpenWorkspace | undefined {
        if (path === undefined) {
            return this.quick();
        }
        return this.list().find((workspace) => workspace.path === path);
    }

    findByController(controllerId: string): OpenWorkspace | undefined {
        return [...this.#open.values()].find((workspace) => workspace.controllerId === controllerId);
    }

    list(): OpenWorkspace[] {
        return [...this.#open.values()].filter((workspace) => workspace.path !== undefined);
    }

    /** The hooks of a workspace as the Customizations view lists them, and what was wrong with their files. */
    static hookView(workspace: OpenWorkspace): { hooks: HookInfo[]; hookIssues: HookIssue[] } {
        const { hooks, agentHooks, agents } = workspace.customizations;
        const disabledBy = new Map(hooks.disabled.map((entry) => [entry.hook, entry.by]));
        const disabledAgents = new Set(agents.filter((agent) => agent.disabledByUser).map((agent) => agent.id));
        return {
            hooks: hookInfos(
                [
                    ...hooks.always,
                    ...hooks.workspace,
                    ...[...agentHooks.values()].flat(),
                    ...hooks.disabled.map(({ hook }) => hook),
                ],
                { trusted: workspace.trusted, disabledBy, disabledAgents },
            ),
            hookIssues: [...hooks.errors, ...hooks.dropped],
        };
    }

    static info(workspace: OpenWorkspace): WorkspaceInfo {
        return {
            path: workspace.path ?? '',
            name: workspace.name,
            controllerId: workspace.controllerId,
            isGitRepo: workspace.isGitRepo,
            branch: workspace.branch,
            resourcePrefix: workspace.resourceId,
            trusted: workspace.trusted,
            trustReasons: workspace.trustReasons,
        };
    }

    #scheduleSessionNotification(workspacePath?: string): void {
        if (this.#notifySessions) {
            return;
        }
        this.#notifySessions = setTimeout(() => {
            this.#notifySessions = undefined;
            runtimeEvents.emit({ type: 'sessions-changed', workspacePath });
        }, 250);
    }

    /** Variables for servers the user configured: the environment and, for want of a better value, the open folder. */
    static #variablesFor(workspace: OpenWorkspace): Variables {
        return { ...process.env, workspaceFolder: workspace.path };
    }

    /**
     * Applies the folder's `.env` file to the environment, or takes it back, to match whether the folder is trusted.
     * Resolves to true when the environment changed, which can change which models have credentials.
     */
    static async #applyDotEnv(workspace: OpenWorkspace): Promise<boolean> {
        if (!workspace.path) {
            return false;
        }
        const file = join(workspace.path, '.env');
        const mtimeMs = await stat(file)
            .then((info) => info.mtimeMs)
            .catch(() => undefined);
        if (!workspace.trusted || mtimeMs === undefined) {
            const applied = workspace.envFile?.applied;
            workspace.envFile = undefined;
            if (applied) {
                unloadEnvFile(applied);
            }
            return Boolean(applied);
        }
        if (workspace.envFile?.mtimeMs === mtimeMs) {
            return false;
        }
        if (workspace.envFile) {
            unloadEnvFile(workspace.envFile.applied);
        }
        const applied = loadEnvFile(file);
        workspace.envFile = { mtimeMs, applied };
        return Object.keys(applied).length > 0;
    }

    /** Resolves a model reference from a custom agent file: a bare name such as `gpt-5.4`, or a full `provider/model` id. */
    resolveModelReference(reference: string): string | undefined {
        const wanted = reference.trim();
        return (
            this.#modelCatalog.find((model) => model.hasApiKey && model.id === wanted)?.id ??
            this.#modelCatalog.find(
                (model) => model.hasApiKey && model.modelName.toLowerCase() === wanted.toLowerCase(),
            )?.id
        );
    }

    #register(controller: AgentController): void {
        // `Mastra` copies the controllers passed to its constructor, so later ones join its live registry here.
        this.#options.mastra.listAgentControllers()[controller.id] = controller;
        controller.__registerMastra(this.#options.mastra);
    }

    async #dispose(workspace: OpenWorkspace, built: BuiltController | undefined = workspace.built): Promise<void> {
        for (const unsubscribe of workspace.unsubscribers.splice(0)) {
            unsubscribe();
        }
        workspace.hooks.destroy();
        if (!built) {
            return;
        }
        const registry = this.#options.mastra.listAgentControllers();
        if (registry[workspace.controllerId] === built.controller) {
            Reflect.deleteProperty(registry, workspace.controllerId);
        }
        await built.controller.destroy().catch(() => undefined);
        await built.workspace?.destroy().catch(() => undefined);
        // Destroying the controller leaves its agent registered under its id, and Mastra then skips the agent of the
        // rebuilt controller, which shares that id. An agent Mastra does not know cannot use custom model gateways.
        this.#options.mastra.removeAgent(built.agent.id);
    }

    #watchSessions(workspace: OpenWorkspace, controller: AgentController): void {
        controller.onSessionCreated((session) => {
            const toolNames = new Map<string, string>();
            session.subscribe((event) => {
                if (event.type === 'tool_start') {
                    toolNames.set(event.toolCallId, event.toolName);
                }
                const edited =
                    event.type === 'tool_end' &&
                    EDIT_TOOLS.has(toolNames.get(event.toolCallId) ?? '') &&
                    !event.denied &&
                    !event.isError;
                if (
                    edited ||
                    event.type === 'agent_start' ||
                    event.type === 'agent_end' ||
                    event.type === 'mode_changed' ||
                    event.type === 'model_changed' ||
                    event.type === 'thread_title_updated'
                ) {
                    this.#scheduleSessionNotification(workspace.path);
                }
                // A finished turn is what a title can be written from.
                if (event.type === 'agent_end' && event.reason === 'complete') {
                    void this.#generateTitle(workspace, session);
                }
                this.#onSessionEvent(workspace, session, event);
            });
        });
    }

    /** The session events that are hook events: the end of a turn, a tool the user refused, and an error. */
    #onSessionEvent(
        workspace: OpenWorkspace,
        session: Session,
        event: { type: string; reason?: string; denied?: boolean; error?: unknown },
    ): void {
        const { hooks } = workspace;
        if (hooks.empty) {
            return;
        }
        const sessionId = session.identity.getId();
        const agentId =
            workspace.built.modes.find((mode) => mode.id === session.mode.get())?.metadata?.kind === 'custom-agent'
                ? session.mode.get()
                : undefined;
        if (event.type === 'tool_end' && event.denied) {
            // The user refused the call: its decision is not waiting for an execution anymore.
            hooks.forgetCalls(sessionId);
        } else if (event.type === 'agent_end') {
            hooks.forgetCalls(sessionId);
            if (event.reason === 'complete') {
                void hooks
                    .agentStopped(sessionId, agentId)
                    .catch((error: unknown) =>
                        this.#options.log.warn('agentStop hooks did not finish', { error: String(error) }),
                    );
            }
        } else if (event.type === 'error') {
            void hooks.errorOccurred(sessionId, agentId, event.error, 'model_call', true);
        }
    }

    /** The hooks of a workspace's sessions, with what they need from the manager. */
    #createHooks(workspace: OpenWorkspace): HookRuntime {
        const agents = new Map(
            workspace.customizations.agents
                .filter((agent) => !agent.error && !agent.disabledByUser)
                .map((agent) => [
                    agent.id,
                    {
                        id: agent.id,
                        name: agent.name,
                        description: agent.description,
                        scope: agent.scope,
                        sourceFile: agent.path,
                    },
                ]),
        );
        const agentHooks = new Map<string, HookConfig[]>();
        for (const [id, hooks] of workspace.customizations.agentHooks) {
            const active = hooks.filter(
                (hook) => !hook.disabledByUser && (workspace.trusted || hook.agent?.scope !== 'workspace'),
            );
            if (!workspace.customizations.hooks.allDisabled && agents.has(id) && active.length > 0) {
                agentHooks.set(id, active);
            }
        }
        return new HookRuntime({
            set: workspace.customizations.hooks,
            agentHooks,
            agents,
            root: workspace.path ?? this.#options.home,
            trusted: workspace.trusted,
            categoryOf: createToolCategoryResolver(new Set(Object.keys(workspace.mcpTools))),
            sessions: workspace.hookSessions,
            log: this.#options.log.child({ source: 'hooks' }),
            approvalOf: async (sessionId, toolName, requestContext) => {
                const session = workspace.built && (await workspace.built.controller.getSession(sessionId));
                return session ? session.resolveToolApproval(toolName, requestContext) : 'ask';
            },
            abort: (sessionId) => {
                void WorkspaceManager.#liveSession(workspace, sessionId).then((session) => session?.abort());
            },
            send: async (sessionId, content) => {
                const session = await WorkspaceManager.#liveSession(workspace, sessionId);
                if (session) {
                    await session.queueMessage({ content });
                }
            },
            transcriptPath: (sessionId) => this.#transcript(workspace, sessionId),
        });
    }

    static async #liveSession(workspace: OpenWorkspace, sessionId: string): Promise<Session | undefined> {
        return workspace.built && WorkspaceManager.resume(workspace, sessionId);
    }

    /**
     * Writes the transcript of a session for hooks that read `transcriptPath`, and returns its path. `undefined` when
     * the session's messages cannot be read.
     */
    async #transcript(workspace: OpenWorkspace, sessionId: string): Promise<string | undefined> {
        const controller = workspace.built?.controller;
        if (!controller) {
            return undefined;
        }
        try {
            const messages: TranscriptMessage[] = [];
            for (let page = 0; ; page += 1) {
                const result = await controller.queryThreadMessages({
                    threadId: sessionId,
                    perPage: 200,
                    page,
                    orderBy: { field: 'createdAt', direction: 'ASC' },
                });
                messages.push(...result.messages);
                if (result.messages.length < 200) {
                    break;
                }
            }
            const file = join(this.#options.dataDir, 'transcripts', `${sessionId}.jsonl`);
            const lines = transcriptLines(messages, {
                sessionId,
                cwd: workspace.path ?? this.#options.home,
            });
            await mkdir(dirname(file), { recursive: true });
            await writeFile(file, `${lines.join('\n')}\n`);
            return file;
        } catch (error) {
            this.#options.log.debug('Could not write a session transcript', { error: String(error) });
            return undefined;
        }
    }

    /** Lets the hooks see a prompt that is about to reach a session by another way than the user typing it. */
    async announce(workspacePath: string | undefined, session: Session, content: string): Promise<void> {
        const workspace = workspacePath ? this.find(workspacePath) : this.quick();
        if (workspace) {
            await announcePrompt(workspace, session, content);
        }
    }

    /**
     * Ends the sessions this process still has open, for their `sessionEnd` hooks, and stops the hooks. The hooks
     * get a moment to finish, as they would be cut off with the process.
     */
    async shutdown(): Promise<void> {
        this.#stopMcpConfigWatch();
        this.#stopMcpToolWatch();
        const open = [...this.#open.values()].filter((candidate) => candidate.built);
        const ends = open.flatMap((workspace) =>
            workspace.hookSessions.ids().map((sessionId) => workspace.hooks.sessionEnded(sessionId, 'user_exit')),
        );
        await Promise.race([
            Promise.all(ends),
            new Promise<void>((resolve) => {
                setTimeout(resolve, SHUTDOWN_HOOK_GRACE_MS);
            }),
        ]);
        for (const workspace of open) {
            workspace.hooks.destroy();
        }
        await Promise.all(open.map((workspace) => this.#options.mcp.disconnect(workspace.path)));
    }

    /** After a session's first turn, replaces its placeholder title with one Mastra generates from the conversation. */
    async #generateTitle(workspace: OpenWorkspace, session: Session): Promise<void> {
        const threadId = session.thread.getId();
        if (!threadId) {
            return;
        }
        try {
            if ((await session.thread.getSetting({ key: 'htpTitled' })) === true) {
                return;
            }
            // The scripted test model cannot write titles; the first-message snippet set on send stays.
            const title = session.model.get().startsWith('mock/')
                ? undefined
                : await workspace.built.controller.generateThreadTitle({
                      threadId,
                      sessionId: session.identity.getId(),
                  });
            await session.thread.setSetting({ key: 'htpTitled', value: true });
            if (title) {
                this.#scheduleSessionNotification(workspace.path);
            }
        } catch (error) {
            this.#options.log.debug('Could not generate a session title', { error: String(error) });
        }
    }

    #rescan(workspace: OpenWorkspace, variables: Variables): void {
        const { copilotHome, dataDir, home } = this.#options;
        const disabled = new Set(this.#options.settings.get().disabledCustomizations);
        // What a folder's `.env` holds is the folder's business: its servers may use it once it is trusted, and the
        // servers the user configured never do.
        const workspaceVariables = workspace.path && workspace.trusted ? loadDotEnv(join(workspace.path, '.env')) : {};
        workspace.customizations = discoverCustomizations({
            workspaceRoot: workspace.path,
            copilotHome,
            dataDir,
            home,
            disabled,
        });
        workspace.mcpConfig = loadMcpServers({
            workspaceRoot: workspace.path,
            copilotHome,
            dataDir,
            variables,
            workspaceVariables,
            trusted: workspace.trusted,
        }).servers.map((server) => {
            const toggle = customizationToggle(disabled, 'mcp', server.sourceFile, server.name);
            return { ...server, ...toggle, enabled: server.enabled && !toggle.disabledByUser };
        });
        workspace.lspConfig = loadLspServers({
            workspaceRoot: workspace.path,
            copilotHome,
            dataDir,
            variables,
            workspaceVariables,
            trusted: workspace.trusted,
        })
            .servers.filter((server) => workspace.path !== undefined || server.scope !== 'builtin')
            .map((server) => {
                const toggle = customizationToggle(disabled, 'lsp', server.sourceFile, server.name);
                return { ...server, ...toggle, disabled: server.disabled || toggle.disabledByUser };
            });
        workspace.lspServers = workspace.lspConfig.map((server) => ({
            name: server.name,
            scope: server.scope,
            sourceFile: server.scope === 'builtin' ? undefined : server.sourceFile,
            command: server.command,
            args: server.args,
            fileExtensions: server.fileExtensions,
            enabled: !server.disabled,
            status: server.disabled ? 'unavailable' : server.error ? 'error' : 'idle',
            error: server.error,
            toggleId: server.toggleId,
            disabledByUser: server.disabledByUser,
        }));
        workspace.fingerprint = JSON.stringify([
            workspace.customizations.fingerprint,
            workspace.mcpConfig,
            workspace.lspConfig,
        ]);
        const waiting = (servers: { error?: string; disabledByUser?: boolean }[]) =>
            servers.filter((server) => server.error === WAITING_FOR_TRUST && !server.disabledByUser).length;
        const servers = waiting(workspace.mcpConfig);
        const languageServers = waiting(workspace.lspConfig);
        const activeAgents = new Set(
            workspace.customizations.agents.filter((agent) => !agent.disabledByUser).map((agent) => agent.id),
        );
        const hooks =
            workspace.customizations.hooks.workspace.filter((hook) => !hook.disabledByUser).length +
            [...workspace.customizations.agentHooks.values()]
                .flat()
                .filter(
                    (hook) =>
                        !hook.disabledByUser && hook.agent?.scope === 'workspace' && activeAgents.has(hook.agent.id),
                ).length;
        const count = (amount: number, noun: string) =>
            `${amount} ${noun}${amount === 1 ? '' : 's'} defined in this folder`;
        workspace.trustReasons = workspace.trusted
            ? []
            : [
                  ...(servers > 0 ? [count(servers, 'MCP server')] : []),
                  ...(languageServers > 0 ? [count(languageServers, 'language server')] : []),
                  ...(hooks > 0 ? [count(hooks, 'hook')] : []),
                  ...(workspace.path && existsSync(join(workspace.path, '.env'))
                      ? ['a .env file with variables for this app']
                      : []),
              ];
    }

    async #build(workspace: OpenWorkspace, backgroundMcp = false): Promise<void> {
        const log = this.#options.log.child({ workspace: workspace.name });
        // The listing was made of the controller that is being replaced.
        workspace.toolListing = undefined;
        const mcpChanged = JSON.stringify(workspace.mcpConfig) !== workspace.mcpFingerprint;
        if (mcpChanged) {
            const connection = this.#options.mcp.connect(workspace.path, workspace.mcpConfig, log, {
                background: backgroundMcp,
            });
            if (backgroundMcp) {
                void connection.catch((error: unknown) =>
                    log.warn('Could not load MCP servers', { error: String(error) }),
                );
            } else {
                await connection;
            }
            workspace.mcpFingerprint = JSON.stringify(workspace.mcpConfig);
        }
        // Background discovery publishes status immediately and rebuilds the controller as tools arrive.
        workspace.mcpTools = this.#options.mcp.toolsOf(workspace.path);
        workspace.mcpServers = this.#options.mcp.statuses(workspace.path);
        // The hooks are read again with everything else, and they need the tools their matchers are tested against.
        workspace.hooks.destroy();
        workspace.hooks = this.#createHooks(workspace);
        workspace.unsubscribers.push(
            this.#options.mcp.onStatus((changedPath, servers) => {
                if (changedPath === workspace.path) {
                    workspace.mcpServers = servers;
                    runtimeEvents.emit({ type: 'mcp-status', workspacePath: workspace.path ?? '', servers });
                }
            }),
        );
        const built = buildController({
            controllerId: workspace.controllerId,
            workspacePath: workspace.path,
            workspaceName: workspace.name,
            gitCoAuthor: () => this.#options.settings.get().gitCoAuthor,
            systemPrompt: () => this.#options.settings.get().systemPrompt,
            executionSettings: () => this.#options.settings.get(),
            externalFolders: () =>
                (this.#options.settings.get().externalFolderGrants ?? []).filter(
                    ({ workspacePath }) => workspacePath === workspace.path,
                ),
            customizations: workspace.customizations,
            mcpTools: workspace.mcpTools,
            hooks: workspace.hooks,
            storage: this.#options.storage,
            memory: this.#options.memory,
            agentMemory: this.#options.agentMemory,
            appVersion: this.#options.appVersion,
            defaultPermissions: permissionRulesFor(this.#options.settings.get().permissionPreset),
            gateways: this.#options.gateways,
            modelUseCount: this.#options.modelUsage,
            lspSearchPaths: [this.#options.appRoot],
            plans: {
                directory: workspace.path
                    ? join(workspace.path, '.htp', 'plans')
                    : join(this.#options.dataDir, 'plans'),
                base: workspace.path ?? this.#options.dataDir,
            },
            ...(workspace.path && workspace.lspConfig
                ? { lsp: toMastraLspConfig(workspace.lspConfig, workspace.path) }
                : {}),
            resolveAgentModel: (reference) => this.resolveModelReference(reference),
            codeMode: () => this.#options.settings.get().codeMode === true,
            log,
        });
        this.#register(built.controller);
        try {
            await built.controller.init();
        } catch (error) {
            await this.#dispose(workspace, built);
            throw error;
        }
        workspace.built = built;
        workspace.generation += 1;
        workspace.stale = false;
        this.#watchSessions(workspace, built.controller);
        built.setDefaultModel(this.defaultModel());
        // The Code Mode tools describe themselves from the workspace's tools, which are read here, once.
        await built.prepareCodeMode();
    }

    /**
     * What each mode and custom agent of a workspace is given, as a run of it would be. It is asked of the controller
     * the first time it is wanted, and kept for as long as that controller lives. The tools can only change with
     * what the controller is rebuilt from (the custom agents, the MCP servers and their tools), and a rebuild makes
     * a new workspace state, which starts without a listing.
     */
    async toolListing(workspace: OpenWorkspace): Promise<ToolListing> {
        if (workspace.toolListing?.ok && !this.#refreshes.has(workspace)) {
            return workspace.toolListing;
        }
        // Assembling the tools asks the agent for a model, and which model that is awaits the model catalog, whose
        // first load may have to download it.
        if (!this.#catalogLoad && this.#all().length > 0) {
            this.#catalogLoad = this.#loadCatalog();
        }
        if (this.#catalogLoad) {
            await Promise.race([
                this.#catalogLoad.catch(() => undefined),
                new Promise<void>((resolve) => {
                    setTimeout(resolve, CATALOG_WAIT_MS);
                }),
            ]);
        }
        for (;;) {
            const refresh = this.#refreshes.get(workspace);
            if (refresh) {
                await refresh;
                continue;
            }
            if (workspace.toolListing?.ok) {
                return workspace.toolListing;
            }
            const built = workspace.built;
            if (!built || this.#open.get(workspace.controllerId) !== workspace) {
                return { ok: false, reason: 'failed', detail: 'The workspace is not open' };
            }
            const listing = await listTools(built.controller, {
                modelId: this.defaultModel(),
                categoryOf: createToolCategoryResolver(new Set(Object.keys(workspace.mcpTools))),
            });
            // MCP discovery can replace the controller during the listing. Retry with the current controller.
            if (workspace.built !== built || this.#refreshes.has(workspace)) {
                continue;
            }
            if (listing.ok) {
                workspace.toolListing = listing;
            }
            return listing;
        }
    }

    #all(): OpenWorkspace[] {
        return [...this.#open.values()].filter((workspace) => workspace.built);
    }

    /** The model new sessions start with when neither they nor their agent names one. */
    defaultModel(): string | undefined {
        return pickDefaultModel(this.#modelCatalog, this.#options.settings.get().defaultModelId);
    }

    #applyDefaultModel(): void {
        const model = this.defaultModel();
        for (const workspace of this.#all()) {
            workspace.built.setDefaultModel(model);
        }
    }

    async #loadCatalog(refresh = false): Promise<CatalogModel[]> {
        const generation = ++this.#catalogGeneration;
        const source = this.quick() ?? [...this.#open.values()].find((candidate) => candidate.built);
        try {
            if (refresh && source) {
                source.built.controller.invalidateAvailableModelsCache();
            }
            const models = source ? await source.built.controller.listAvailableModels() : [];
            if (generation !== this.#catalogGeneration) {
                return this.#modelCatalog;
            }
            this.#modelCatalog = models.map((model) => ({
                ...model,
                displayName: this.#options.modelDisplayName?.(model.id),
                reasoningEfforts: reasoningEfforts(model.id),
                apiKeyProviderName: providerApiKeyName(model.provider),
            }));
            this.#applyDefaultModel();
            runtimeEvents.emit({ type: 'models-changed' });
            return this.#modelCatalog;
        } catch (error) {
            // Leave the load uncached so that a later request tries again.
            if (generation === this.#catalogGeneration) {
                this.#catalogLoad = undefined;
            }
            this.#options.log.warn('Could not load the model catalog', { error: String(error) });
            return this.#modelCatalog;
        }
    }

    /**
     * The models every workspace can use, the same for all of them. The first load may have to download the model
     * catalog; `timeoutMs` bounds how long to wait for a load that is still running, and answers with what is known.
     */
    async models({ timeoutMs = Infinity, refresh = false } = {}): Promise<CatalogModel[]> {
        if (refresh || (!this.#catalogLoad && this.#all().length > 0)) {
            this.#catalogLoad = this.#loadCatalog(refresh);
        }
        if (this.#catalogLoad) {
            await (Number.isFinite(timeoutMs)
                ? Promise.race([
                      this.#catalogLoad,
                      new Promise<void>((resolve) => {
                          setTimeout(resolve, timeoutMs);
                      }),
                  ])
                : this.#catalogLoad);
        }
        return this.#modelCatalog;
    }

    /** The model a new session starts with: the one asked for, else the default. Fails with a reason when neither works. */
    #sessionModel(requested: string | undefined): string {
        if (!requested) {
            const model = this.defaultModel();
            if (!model) {
                throw new RouteError(
                    'No model is available. Add a provider API key, or start Ollama, then try again.',
                    400,
                );
            }
            return model;
        }
        const known = this.#modelCatalog.find((model) => model.id === requested);
        if (known && !known.hasApiKey) {
            throw new RouteError(
                `No API key is configured for ${known.provider}. Set ${known.apiKeyEnvVar}, then try again.`,
                400,
            );
        }
        if (known) {
            return known.id;
        }
        const byName = this.resolveModelReference(requested);
        if (byName) {
            return byName;
        }
        if (AVAILABLE_ID_PATTERN.test(requested)) {
            // A full id is taken as given: the catalog can lag behind, for example right after a model is pulled into Ollama.
            return requested;
        }
        throw new RouteError(`Model "${requested}" is not available. Pick one from the model list.`, 400);
    }

    async setCustomizationEnabled(id: string, enabled: boolean): Promise<void> {
        const disabled = new Set(this.#options.settings.get().disabledCustomizations);
        if (enabled === !disabled.has(id)) {
            return;
        }
        if (enabled) {
            disabled.delete(id);
        } else {
            disabled.add(id);
        }
        this.#options.settings.update({ disabledCustomizations: [...disabled] });
        for (const workspace of this.#all()) {
            await this.refresh(workspace);
        }
    }

    /** Rescans a workspace and rebuilds its controller when something changed. Returns whether it was rebuilt. */
    async refresh(workspace: OpenWorkspace, options: { force?: boolean } = {}): Promise<boolean> {
        const previous = this.#refreshes.get(workspace);
        const pending = Promise.resolve(previous)
            .catch(() => false)
            .then(() => this.#refresh(workspace, options));
        this.#refreshes.set(workspace, pending);
        try {
            return await pending;
        } finally {
            if (this.#refreshes.get(workspace) === pending) {
                this.#refreshes.delete(workspace);
            }
        }
    }

    /** A deferred rebuild must not start another run with outdated customizations. */
    static #requireCurrentController(workspace: OpenWorkspace, activeThreadId?: string): void {
        if (!workspace.stale) {
            return;
        }
        if (
            activeThreadId !== undefined &&
            workspace.built.controller
                .listActiveThreadRuns()
                .some((run) => run.resourceId === workspace.resourceId && run.threadId === activeThreadId)
        ) {
            return;
        }
        throw new RouteError(
            'Workspace customizations have changed. Wait for active sessions to finish and try again.',
            409,
        );
    }

    async #refresh(workspace: OpenWorkspace, options: { force?: boolean }): Promise<boolean> {
        if (!workspace.built || this.#open.get(workspace.controllerId) !== workspace) {
            return false;
        }
        // The folder's `.env` goes first: it can change which models have credentials, and what its servers expand to.
        const envChanged = await WorkspaceManager.#applyDotEnv(workspace);
        if (envChanged) {
            void this.models({ refresh: true });
        }
        const variables = WorkspaceManager.#variablesFor(workspace);
        workspace.branch = workspace.path && workspace.isGitRepo ? await gitBranch(workspace.path) : undefined;
        const before = workspace.fingerprint;
        this.#rescan(workspace, variables);
        if (!options.force && !workspace.stale && before === workspace.fingerprint) {
            return false;
        }
        // Mastra's run registry is shared by controllers using the same pubsub. Only this
        // workspace's resource can prevent replacing its controller.
        if (workspace.built.controller.listActiveThreadRuns().some((run) => run.resourceId === workspace.resourceId)) {
            // Never interrupt a running agent; the next send or periodic refresh picks the change up.
            workspace.stale = true;
            return false;
        }
        workspace.stale = true;
        await this.#dispose(workspace);
        await this.#build(workspace);
        runtimeEvents.emit({ type: 'customizations-changed', workspacePath: workspace.path ?? '' });
        runtimeEvents.emit({ type: 'workspaces-changed' });
        return true;
    }

    async #create(path: string | undefined, trusted: boolean, backgroundMcp: boolean): Promise<OpenWorkspace> {
        let name = 'Quick chat';
        let isGitRepo = false;
        let branch: string | undefined;
        if (path !== undefined) {
            name = basename(path) || path;
            isGitRepo = await gitIsRepo(path);
            branch = isGitRepo ? await gitBranch(path) : undefined;
        }
        const empty: CustomizationSnapshot = {
            instructions: { files: [], always: [], nested: [], matching: [], manual: [] },
            skills: [],
            agents: [],
            hooks: emptyHookSet(),
            agentHooks: new Map<string, HookConfig[]>(),
            fingerprint: '',
        };
        const workspace: OpenWorkspace = {
            path,
            name,
            controllerId: keyFor(path),
            resourceId: path ? `ws:${path}` : QUICK_CONTROLLER_ID,
            built: undefined as unknown as BuiltController,
            hooks: undefined as unknown as HookRuntime,
            hookSessions: new HookSessions(),
            toolListing: undefined,
            customizations: empty,
            mcpConfig: [],
            mcpServers: [],
            mcpTools: {},
            mcpFingerprint: '',
            lspServers: [],
            isGitRepo,
            branch,
            trusted,
            trustReasons: [],
            fingerprint: '',
            stale: false,
            generation: 0,
            unsubscribers: [],
        };
        workspace.hooks = this.#createHooks(workspace);
        try {
            await WorkspaceManager.#applyDotEnv(workspace);
            this.#rescan(workspace, WorkspaceManager.#variablesFor(workspace));
            await this.#build(workspace, backgroundMcp);
        } catch (error) {
            if (workspace.envFile) {
                unloadEnvFile(workspace.envFile.applied);
            }
            await this.#dispose(workspace);
            await this.#options.mcp.disconnect(workspace.path);
            throw error;
        }
        this.#open.set(workspace.controllerId, workspace);
        // Catalog discovery needs an initialized controller, but opening a folder doesn't wait for it.
        this.#catalogLoad ??= this.#loadCatalog();
        if (path) {
            this.#options.settings.rememberWorkspace(path);
        }
        runtimeEvents.emit({ type: 'workspaces-changed' });
        return workspace;
    }

    /** Opens a folder, or makes sure the no-workspace "quick" controller exists when called without a path. */
    async open(
        inputPath?: string,
        options: { trusted?: boolean; backgroundMcp?: boolean } = {},
    ): Promise<OpenWorkspace> {
        const path = inputPath === undefined ? undefined : await realpath(inputPath);
        if (path !== undefined && !(await stat(path)).isDirectory()) {
            throw new Error(`Not a folder: ${inputPath}`);
        }
        const key = keyFor(path);
        const existing = this.#open.get(key) ?? this.#opening.get(key);
        if (existing) {
            const ready = await existing;
            return path !== undefined && options.trusted !== undefined && options.trusted !== ready.trusted
                ? this.setTrusted(path, options.trusted)
                : ready;
        }
        // A second request can arrive while the first is initializing. Share the opening
        // promise and keep the workspace out of the public registry until its controller is ready.
        const opening = this.#create(
            path,
            path === undefined || (options.trusted ?? this.#options.settings.get().trustedWorkspaces.includes(path)),
            options.backgroundMcp === true,
        );
        this.#opening.set(key, opening);
        try {
            return await opening;
        } finally {
            this.#opening.delete(key);
        }
    }

    async close(path: string): Promise<void> {
        await this.#opening.get(keyFor(path))?.catch(() => undefined);
        const workspace = this.find(path);
        if (!workspace?.path) {
            return;
        }
        this.#open.delete(workspace.controllerId);
        await this.#refreshes.get(workspace)?.catch(() => undefined);
        if (workspace.envFile) {
            unloadEnvFile(workspace.envFile.applied);
            workspace.envFile = undefined;
        }
        await this.#dispose(workspace);
        await this.#options.mcp.disconnect(workspace.path);
        runtimeEvents.emit({ type: 'workspaces-changed' });
    }

    /** Records that the user does or does not trust the folder, and applies or takes back everything it defines. */
    async setTrusted(path: string, trusted: boolean): Promise<OpenWorkspace> {
        const workspace = this.find(path);
        if (!workspace?.path) {
            throw new Error('Workspace is not open');
        }
        const others = this.#options.settings.get().trustedWorkspaces.filter((entry) => entry !== workspace.path);
        this.#options.settings.update({ trustedWorkspaces: trusted ? [...others, workspace.path] : others });
        workspace.trusted = trusted;
        await this.refresh(workspace, { force: true });
        return workspace;
    }

    static async sessions(workspace: OpenWorkspace): Promise<SessionSummary[]> {
        const { controller } = workspace.built;
        const summaries: SessionSummary[] = [];
        for (const thread of await controller.queryThreads({ resourceId: workspace.resourceId })) {
            const live = await controller.getSession(thread.id);
            const metadata = thread.metadata ?? {};
            summaries.push({
                id: thread.id,
                workspacePath: workspace.path,
                title: firstNonEmpty(thread.title, 'New session'),
                status: live ? sessionStatus(live as Session<HarnessStateLike>) : 'idle',
                modeId: typeof metadata.currentModeId === 'string' ? metadata.currentModeId : undefined,
                modelId: typeof metadata.currentModelId === 'string' ? metadata.currentModelId : undefined,
                reasoning: reasoningSelection.safeParse(metadata[REASONING_SETTING]).data,
                daybreakModelId:
                    typeof metadata[DAYBREAK_SETTING] === 'string' ? metadata[DAYBREAK_SETTING] : undefined,
                createdAt: thread.createdAt.toISOString(),
                updatedAt: thread.updatedAt.toISOString(),
                done: metadata.htpDone === true,
            });
        }
        return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }

    /** Live session for a stored thread, recreated from storage when the runtime restarted in between. */
    static async resume(workspace: OpenWorkspace, threadId: string): Promise<Session | undefined> {
        try {
            const { controller } = workspace.built;
            const thread = await controller.queryThreadById({ threadId });
            if (thread?.resourceId !== workspace.resourceId) {
                return undefined;
            }
            const live = await controller.getSession(threadId);
            // A session created without a thread ID can be bound to a different thread in the same workspace.
            const session =
                live?.thread.getId() === threadId && live.identity.getResourceId() === workspace.resourceId
                    ? live
                    : await controller.createSession({
                          id: threadId,
                          resourceId: workspace.resourceId,
                          threadId,
                          resumeOnly: true,
                      });
            if (session.thread.getId() !== threadId) {
                return undefined;
            }
            const disabledAgents = workspace.customizations.agents.filter((agent) => agent.disabledByUser);
            if (disabledAgents.length > 0) {
                // Mastra initializes a session with the default mode when the stored mode is unavailable.
                // Use the saved selection to keep such a chat in read-only Ask after its agent is disabled.
                const savedMode = await session.thread.getSetting({ key: 'currentModeId' });
                if (
                    disabledAgents.some((agent) => agent.id === savedMode) &&
                    !workspace.built.modes.some((mode) => mode.id === savedMode)
                ) {
                    await session.mode.switch({ modeId: 'ask' });
                }
            }
            return session;
        } catch {
            return undefined;
        }
    }

    async createSession(request: CreateSessionRequest, tags?: Record<string, string>): Promise<SessionSummary> {
        const workspace = request.workspacePath ? this.find(request.workspacePath) : this.quick();
        if (!workspace) {
            throw new Error('Open the workspace before starting a session in it');
        }
        await this.refresh(workspace);
        WorkspaceManager.#requireCurrentController(workspace);
        // Without a named model there is nothing to choose from until the catalog has loaded at least once.
        const models = await this.models({ timeoutMs: request.modelId ? CATALOG_WAIT_MS : 0 });
        if (models.length === 0 && !request.modelId && this.#catalogLoad) {
            await this.models();
        }
        WorkspaceManager.#requireCurrentController(workspace);
        // A custom agent runs on the model its file names unless the session is started on one of its own.
        const disabledAgent = workspace.customizations.agents.some(
            (agent) => agent.id === request.modeId && agent.disabledByUser,
        );
        const mode = workspace.built.modes.find(
            (candidate) => candidate.id === (disabledAgent ? 'ask' : request.modeId),
        );
        const modelId = (request.modelId ? undefined : mode?.defaultModelId) ?? this.#sessionModel(request.modelId);
        const selected = request.reasoning;
        if (selected !== undefined) {
            if (selected?.modelId !== modelId) {
                throw new RouteError('The model changed before its reasoning effort was saved', 409);
            }
            validateEffort(modelId, selected.effort);
        }
        const id = randomUUID();
        const session = await workspace.built.controller.createSession({
            id,
            resourceId: workspace.resourceId,
            threadId: id,
            tags: workspace.path ? { ...tags, projectPath: workspace.path } : tags,
        });
        if (mode) {
            await session.mode.switch({ modeId: mode.id });
        }
        await session.model.switch(modelId);
        if (selected) {
            await session.thread.setSetting({ key: REASONING_SETTING, value: selected });
        }
        await applyPermissions(session, request.permissions ?? this.#options.settings.get().permissionPreset);
        const summary = (await WorkspaceManager.sessions(workspace)).find((candidate) => candidate.id === id);
        if (!summary) {
            throw new Error('The session could not be created');
        }
        // A session begins when it is created: its hooks may add context to it, or send a prompt of their own.
        await workspace.hooks.sessionStarted(id, 'startup');
        runtimeEvents.emit({ type: 'sessions-changed', workspacePath: workspace.path });
        return summary;
    }

    static async setReasoning(
        workspace: OpenWorkspace,
        threadId: string,
        modelId: string,
        effort: unknown,
    ): Promise<void> {
        const thread = await workspace.built.controller.queryThreadById({ threadId });
        const session =
            thread?.resourceId === workspace.resourceId && (await WorkspaceManager.resume(workspace, threadId));
        if (!session) {
            throw new RouteError('Session not found', 404);
        }
        if (session.model.get() !== modelId) {
            throw new RouteError('The model changed before its reasoning effort was saved', 409);
        }
        if (effort !== null) {
            validateEffort(modelId, effort);
        }
        await session.thread.setSetting({
            key: REASONING_SETTING,
            value: effort === null ? null : { modelId, effort },
        });
        runtimeEvents.emit({ type: 'sessions-changed', workspacePath: workspace.path });
    }

    async toggleDaybreak(workspace: OpenWorkspace, threadId: string): Promise<{ enabled: boolean; modelId: string }> {
        const thread = await workspace.built.controller.queryThreadById({ threadId });
        const session =
            thread?.resourceId === workspace.resourceId && (await WorkspaceManager.resume(workspace, threadId));
        if (!session) {
            throw new RouteError('Session not found', 404);
        }
        if (session.run.isRunning() || session.run.getRunId() || this.#conversationCommands.has(threadId)) {
            throw new RouteError('Wait for the current action to finish.', 409);
        }
        const modelId = session.model.get();
        if (!modelId || !supportsDaybreakBlue(modelId)) {
            throw new RouteError('Choose a compatible OpenAI model, such as GPT-6 Sol.', 409);
        }
        this.#conversationCommands.add(threadId);
        try {
            const enabled = (await session.thread.getSetting({ key: DAYBREAK_SETTING })) !== modelId;
            await session.thread.setSetting({ key: DAYBREAK_SETTING, value: enabled ? modelId : null });
            runtimeEvents.emit({ type: 'sessions-changed', workspacePath: workspace.path });
            return { enabled, modelId };
        } finally {
            this.#conversationCommands.delete(threadId);
        }
    }

    async conversationGoal(
        workspace: OpenWorkspace,
        threadId: string,
        change?: GoalAction,
    ): Promise<ConversationGoal | null> {
        const { controller, agent } = workspace.built;
        const thread = await controller.queryThreadById({ threadId });
        if (thread?.resourceId !== workspace.resourceId) {
            throw new RouteError('Session not found', 404);
        }
        const options = { threadId };
        const goalMaxRuns = this.#options.settings.get().goalMaxRuns;
        let current;
        let prompt: string | undefined;
        if (change) {
            const session = await WorkspaceManager.resume(workspace, threadId);
            if (!session) {
                throw new RouteError('Session not found', 404);
            }
            if (this.#conversationCommands.has(threadId)) {
                throw new RouteError('Wait for the current conversation command to finish.', 409);
            }
            this.#conversationCommands.add(threadId);
            try {
                current = await agent.getObjective(options);
                if (change.action !== 'set' && !current) {
                    throw new RouteError('This conversation has no goal.', 409);
                }
                if (change.action === 'resume' && current?.status === 'done') {
                    throw new RouteError('This goal is already complete. Set a new goal to continue.', 409);
                }
                if (session.run.isRunning() || session.run.getRunId()) {
                    if (change.action !== 'pause' && change.action !== 'clear') {
                        throw new RouteError('Pause the goal or wait for the current turn to finish.', 409);
                    }
                    if (current?.status === 'active') {
                        session.abort();
                        await session.abortSettled({ untilIdle: true });
                        if (session.run.isRunning() || session.run.getRunId()) {
                            throw new RouteError(
                                'The current turn is still stopping. Try again when it finishes.',
                                409,
                            );
                        }
                        current = await agent.getObjective(options);
                    }
                }
                switch (change.action) {
                    case 'set':
                    case 'edit': {
                        const paused = change.action === 'edit' && current?.status === 'paused';
                        current = await agent.setObjective(change.objective, {
                            ...options,
                            resourceId: workspace.resourceId,
                            maxRuns: goalMaxRuns,
                        });
                        if (current) {
                            await workspace.built.progress.reset(threadId);
                        }
                        if (paused) {
                            current = await agent.updateObjectiveOptions({ ...options, status: 'paused' });
                        } else {
                            prompt = change.objective;
                        }
                        break;
                    }
                    case 'pause':
                        if (current?.status !== 'done') {
                            current = await agent.updateObjectiveOptions({ ...options, status: 'paused' });
                        }
                        break;
                    case 'resume': {
                        const runsUsed = current?.runsUsed ?? 0;
                        current = await agent.updateObjectiveOptions({
                            ...options,
                            status: 'active',
                            maxRuns: runsUsed + goalMaxRuns,
                        });
                        prompt = 'Continue working toward the current goal.';
                        break;
                    }
                    case 'clear':
                        await agent.clearObjective(options);
                        await workspace.built.progress.reset(threadId);
                        current = undefined;
                        break;
                    default:
                        throw new RouteError('Unknown goal action.', 400);
                }
                if (!current && change.action !== 'clear') {
                    throw new RouteError('The goal could not be saved.', 502);
                }
            } finally {
                this.#conversationCommands.delete(threadId);
            }
        } else {
            current = await agent.getObjective(options);
        }
        if (prompt) {
            await this.sendMessage(workspace.path, threadId, prompt);
        }
        if (!current) {
            return null;
        }
        const { objective, status, runsUsed, maxRuns = goalMaxRuns, pausedReason } = current;
        return {
            objective,
            status,
            runsUsed,
            maxRuns,
            pausedReason,
            checkpoint: await workspace.built.progress.read(threadId, current),
        };
    }

    /** System messages from the earliest recorded model call in this conversation. */
    async recordedSystemPrompt(workspace: OpenWorkspace, threadId: string): Promise<RecordedSystemMessage[]> {
        const { resourceId } = workspace;
        const thread = await workspace.built.controller.queryThreadById({ threadId });
        if (thread?.resourceId !== resourceId) {
            throw new RouteError('Session not found', 404);
        }
        await this.#options.mastra.observability.flush();
        const store = await this.#options.storage.getStore('observability');
        if (!store) {
            return [];
        }
        for (let page = 0; ; page += 1) {
            const result = await store.listTracesLight({
                filters: { threadId, resourceId, spanType: SpanType.AGENT_RUN },
                pagination: { page, perPage: 10 },
                orderBy: { field: 'startedAt', direction: 'ASC' },
            });
            for (const { traceId } of result.spans) {
                const trace = await store.getStructure({ traceId });
                const first = trace?.spans
                    .filter(
                        (span) =>
                            span.spanType === SpanType.MODEL_INFERENCE &&
                            span.threadId === threadId &&
                            span.resourceId === resourceId,
                    )
                    .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime())[0];
                if (!first) {
                    continue;
                }
                const recorded = await store.getSpan({ traceId, spanId: first.spanId });
                const input: unknown = recorded?.span.input;
                return Array.isArray(input)
                    ? input.flatMap<RecordedSystemMessage>((message: unknown) => {
                          const item = message as { role?: unknown; content?: unknown } | null | undefined;
                          return item?.role === 'system' && typeof item.content === 'string'
                              ? [{ role: 'system', content: item.content, createdAt: first.startedAt.toISOString() }]
                              : [];
                      })
                    : [];
            }
            if (!result.pagination?.hasMore) {
                return [];
            }
        }
    }

    async summarizeConversation(workspace: OpenWorkspace, threadId: string, command: 'compact' | 'recap') {
        const thread = await workspace.built.controller.queryThreadById({ threadId });
        const session =
            thread?.resourceId === workspace.resourceId && (await WorkspaceManager.resume(workspace, threadId));
        if (!session) {
            throw new RouteError('Session not found', 404);
        }
        if (session.run.isRunning() || session.run.getRunId() || this.#conversationCommands.has(threadId)) {
            throw new RouteError('Wait for the current action to finish.', 409);
        }
        this.#conversationCommands.add(threadId);
        try {
            const modelId = session.model.get();
            if (!modelId) {
                throw new RouteError('Choose a model for this conversation first.', 409);
            }
            if (command === 'compact') {
                return { compacted: await this.#options.memory.compact(threadId, workspace.resourceId, modelId) };
            }
            return { summary: await this.#options.memory.recap(threadId, workspace.resourceId, modelId) };
        } finally {
            this.#conversationCommands.delete(threadId);
        }
    }

    /** Sends a user message through the in-process session so the workspace is rescanned first. */
    async sendMessage(
        workspacePath: string | undefined,
        threadId: string,
        content: string,
        beforeSend?: (session: Session) => void,
        steer = false,
    ): Promise<void> {
        if (this.#conversationCommands.has(threadId)) {
            throw new RouteError('Wait for the current conversation command to finish.', 409);
        }
        const workspace = workspacePath ? this.find(workspacePath) : this.quick();
        const thread = await workspace?.built.controller.queryThreadById({ threadId });
        if (!workspace || thread?.resourceId !== workspace.resourceId) {
            throw new RouteError('Session not found', 404);
        }
        await this.refresh(workspace);
        WorkspaceManager.#requireCurrentController(workspace, threadId);
        const session = await WorkspaceManager.resume(workspace, threadId);
        if (!session) {
            throw new RouteError('Session not found', 404);
        }
        // Name the session after its first message right away; Mastra refines the title once the first turn completes.
        if ((await session.thread.getSetting({ key: 'htpSnippet' })) !== true) {
            await session.thread.rename({ title: trimToSnippet(content, TITLE_SNIPPET_LENGTH) || 'New session' });
            await session.thread.setSetting({ key: 'htpSnippet', value: true });
        }
        // The turn runs on the session's event stream, so hand the message over instead of awaiting the whole run.
        // A failure before the stream starts would otherwise be an unhandled rejection.
        beforeSend?.(session);
        await announcePrompt(workspace, session, content);
        if (this.#conversationCommands.has(threadId)) {
            throw new RouteError('Wait for the current conversation command to finish.', 409);
        }
        const turn = steer ? session.steer({ content }) : session.sendMessage({ content });
        turn.catch((error: unknown) => {
            session.emit({ type: 'error', error: error instanceof Error ? error : new Error(String(error)) });
        });
    }

    async markDone(workspacePath: string | undefined, threadId: string, done: boolean): Promise<void> {
        const workspace = workspacePath ? this.find(workspacePath) : this.quick();
        const session = workspace && (await WorkspaceManager.resume(workspace, threadId));
        if (!session) {
            return;
        }
        await session.thread.setSetting({ key: 'htpDone', value: done });
        await workspace.built.controller.deleteSession({ sessionId: threadId });
        this.#scheduleSessionNotification(workspacePath);
    }

    async deleteSession(workspacePath: string | undefined, threadId: string): Promise<void> {
        const workspace = workspacePath ? this.find(workspacePath) : this.quick();
        if (!workspace) {
            return;
        }
        const session =
            (await workspace.built.controller.getSession(threadId)) ??
            (await WorkspaceManager.resume(workspace, threadId));
        if (!session) {
            return;
        }
        session.abort();
        // Like `/clear` in Copilot CLI: the hooks run in the background and the session is not held for them.
        void workspace.hooks.sessionEnded(threadId, 'user_exit');
        await unlink(join(this.#options.dataDir, 'transcripts', `${threadId}.jsonl`)).catch(() => undefined);
        await session.thread.delete({ threadId });
        await workspace.built.controller.deleteSession({ sessionId: threadId });
        this.#scheduleSessionNotification(workspacePath);
    }

    /** Files a session changed through edit tools, read from its stored tool calls. */
    async sessionEdits(workspacePath: string | undefined, threadId: string): Promise<GitFileInfo[]> {
        const workspace = workspacePath ? this.find(workspacePath) : this.quick();
        if (!workspace?.path) {
            return [];
        }
        const result = await workspace.built.controller.queryThreadMessages({
            threadId,
            perPage: 500,
            page: 0,
            orderBy: { field: 'createdAt', direction: 'ASC' },
        });
        const edited = new Map<string, GitFileInfo>();
        for (const message of result.messages) {
            for (const part of message.content.parts) {
                if (
                    part.type !== 'tool-invocation' ||
                    part.toolInvocation.state !== 'result' ||
                    part.toolInvocation.isError
                ) {
                    continue;
                }
                if (!EDIT_TOOLS.has(part.toolInvocation.toolName)) {
                    continue;
                }
                for (const path of pathsOfEdit(part.toolInvocation.toolName, part.toolInvocation.args)) {
                    edited.set(path, { path, status: 'modified', staged: false, additions: 0, deletions: 0 });
                }
            }
        }
        const status = await gitStatus(workspace.path);
        for (const file of status.files) {
            if (edited.has(file.path)) {
                edited.set(file.path, file);
            }
        }
        return [...edited.values()];
    }

    /** Absolute path of a file inside a workspace, or `undefined` when the path escapes it. */
    resolveWorkspaceFile(workspacePath: string, relativePath: string): string | undefined {
        const workspace = this.find(workspacePath);
        if (!workspace?.path) {
            return undefined;
        }
        const absolute = join(workspace.path, relativePath);
        return displayRelative(workspace.path, absolute).startsWith('..') ? undefined : absolute;
    }
}

/** A message of the user's own, as the hooks see it: its session may be resumed, and it is announced first. */
async function announcePrompt(workspace: OpenWorkspace, session: Session, content: string): Promise<void> {
    const { hooks } = workspace;
    if (hooks.empty) {
        return;
    }
    const sessionId = session.identity.getId();
    if (!workspace.hookSessions.get(sessionId)) {
        // A session this process has not seen begins again where it was left.
        await hooks.sessionStarted(sessionId, 'resume');
    }
    hooks.noteUserTurn(sessionId);
    await hooks.promptSubmitted(sessionId, content);
}

async function applyPermissions(session: Session, preset: PermissionPreset): Promise<void> {
    const rules = permissionRulesFor(preset);
    for (const [category, policy] of Object.entries(rules.categories)) {
        if (policy) {
            await session.permissions.setForCategory({
                category: category as Parameters<typeof session.permissions.setForCategory>[0]['category'],
                policy,
            });
        }
    }
}
