import { createHash, randomUUID } from 'node:crypto';
import { existsSync, unwatchFile, watchFile } from 'node:fs';
import { mkdir, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { MessageList, type ToolsInput } from '@mastra/core/agent';
import { TITLE_PINNED_THREAD_METADATA_KEY, isThreadTitlePinned } from '@mastra/core/memory';
import {
    type AgentController,
    type AgentControllerThinkingLevel,
    type MessageAuthor,
    type PermissionPolicy,
    type Session,
    isSessionStartupCancelledError,
} from '@mastra/core/agent-controller';
import type { Mastra } from '@mastra/core/mastra';
import type { MastraModelGatewayInterface } from '@mastra/core/llm';
import { RequestContext } from '@mastra/core/request-context';
import type { MastraCompositeStore } from '@mastra/core/storage';
import type { ContextWindowSnapshot, ContextWindowUsage } from '../shared/context-window.js';
import { CONTINUATION_PROMPT, type RunStatusSnapshot, type RunStopKind, currentRunStop } from '../shared/run-status.js';
import { GOAL_CONTINUATION_PROMPT } from './prompts/guidance.js';
import { RunStatusJournal } from './run-status.js';
import type { HandoffDecision, HandoffOffer } from '../shared/handoff.js';
import { INTERACTIVE_HANDOFFS } from './handoff.js';
import { requireMergeryMode } from './integrations/mergery/mode.js';
import {
    MERGERY_TITLE_FALLBACK,
    firstMergeryTitleRequest,
    isLegacyMergeryTitle,
    mergeryTitleText,
} from './integrations/mergery/title.js';
import type { ChatImage } from '../shared/file-context.js';
import { messageWithImages } from './chat-images.js';
import { DISABLED_REQUEST_TOOLS, disabledRequestTools } from './request-tools.js';
import { guardSessionStartup, steerSession } from './steering.js';
import { goalMaxRunsFromNative, nativeGoalMaxRuns } from '../shared/execution-limits.js';
import type { ModelRouterDecision, ModelRouterDefinition, ModelSelection } from '../shared/model-router.js';
import type { DockerSandboxSettings } from '../shared/docker-sandboxes.js';
import type {
    ConversationGoal,
    CreateSessionRequest,
    GitFileInfo,
    GoalAction,
    HookInfo,
    HookIssue,
    LspServerInfo,
    McpServerInfo,
    PermissionPreset,
    QueuedMessage,
    RecordedSystemMessage,
    SessionStatus,
    SessionSummary,
    ToolListing,
    WorkspaceInfo,
} from '../shared/protocol.js';
import { type CustomizationSnapshot, discoverCustomizations } from './customizations/index.js';
import { type HookConfig, emptyHookSet, hookInfos } from './customizations/hooks.js';
import { customizationToggle } from './customizations/preferences.js';
import type { ChannelSessionHooks } from './channel-session-hooks.js';
import { type BuiltController, buildController } from './controller.js';
import type { CompactionMemory } from './compaction.js';
import type { ModelCapabilitiesStore } from './model-capabilities.js';
import type { AgentMemory } from './agent-memory.js';
import { HookRuntime, HookSessions } from './hook-events.js';
import { type TranscriptMessage, transcriptLines } from './hook-transcript.js';
import { runtimeEvents } from './events.js';
import { readWorkspaceEnvironment, workspaceToolEnvironment } from './env.js';
import { gitBranch, gitIsRepo, gitStatus } from './git.js';
import { type LspServerConfig, loadLspServers, toMastraLspConfig } from './lsp-config.js';
import type { Logger } from './log.js';
import type { McpManager } from './mcp.js';
import { type McpServerConfig, loadMcpServers } from './mcp-config.js';
import type { ModelUsageStore } from './model-usage.js';
import {
    classifyAgentMode,
    createRouterClassifier,
    eligibleModelRoutes,
    resolveFixedModelRouter,
    resolveModelRouter,
} from './model-router.js';
import { automaticModelRouting } from '../shared/model-router.js';
import type { OllamaGateway } from './models.js';
import { REASONING_SETTING, reasoningSelection, validateEffort } from './reasoning.js';
import { supportsDaybreakBlue } from '../shared/daybreak.js';
import { DAYBREAK_SETTING } from './daybreak.js';
import type { DiagnosticAttachmentRoot } from './session-diagnostics.js';
import { RuntimeStorage } from './storage.js';
import type { SettingsStore } from './settings.js';
import { CHAT_SANDBOX_SETTING, chatSandboxSelection } from './sandbox-backends/selection.js';
import { dockerProfileSelection } from './sandbox-backends/docker.js';
import type { SandboxBackendRegistry } from './sandbox-backends/registry.js';
import { TOOL, createToolCategoryResolver, permissionRulesFor } from './tools.js';
import { EXTERNAL_HOST_FILES_SETTING } from './external-file-approval.js';
import { EXTERNAL_FILE_TOOLS } from '../shared/external-file-tools.js';
import { listTools } from './tool-listing.js';
import { RouteError, WAITING_FOR_TRUST, displayRelative, firstNonEmpty, trimToSnippet } from './util.js';

import { CATALOG_WAIT_MS, type CatalogModel, WorkspaceModelCatalog } from './workspace/model-catalog.js';
import { WorkspaceContextReader } from './workspace/context-reader.js';
import { ControllerSlot } from './workspace/controller-slot.js';
import { routerHistory } from './workspace/router-continuity.js';
import {
    MODEL_SELECTION,
    ROUTER_DECISION,
    ROUTER_SNAPSHOT,
    ROUTER_TURNS,
    type RoutedTurn,
    routedTurnValues,
    routerDecision,
    selectionValue,
} from './workspace/router-metadata.js';

export const QUICK_CONTROLLER_ID = 'quick';

/** Tools whose successful calls change the workspace and therefore count as a session's edits. */
const EDIT_TOOLS = new Set<string>([TOOL.writeFile, TOOL.editFile, TOOL.deletePath, TOOL.mkdir, TOOL.applyPatch]);

/** How long the app waits at shutdown for the `sessionEnd` hooks of its sessions. */
const SHUTDOWN_HOOK_GRACE_MS = 1500;
const MCP_CONFIG_WATCH_MS = 750;

/** Length of the title derived from a session's first message. */
const TITLE_SNIPPET_LENGTH = 80;

type Variables = Record<string, string | undefined>;

export interface OpenWorkspace {
    /** Resolved workspace folder; `undefined` for quick chats without a workspace. */
    path?: string;
    name: string;
    controllerId: string;
    /** Mastra memory resource that owns the workspace's threads. */
    resourceId: string;
    readonly controllerSlot: ControllerSlot;
    readonly built: BuiltController;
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
    readonly hooks: HookRuntime;
    /**
     * The listing of {@link WorkspaceManager.toolListing} for the current controller: `undefined` until one has
     * been made, and after one that failed.
     */
    toolListing?: ToolListing;
    /** What the hooks know about each session. It outlives the controller, so a rebuild does not replay a session. */
    hookSessions: HookSessions;
    /** Live sessions of the current controller, including sessions parked on a tool suspension. */
    liveSessions: Set<Session>;
    /**
     * Whether the folder is trusted. Until it is, nothing the folder defines runs in this process: its MCP servers,
     * its language servers and hooks, and the variables of its `.env` file.
     */
    trusted: boolean;
    /** What the folder defines that waits for trust; empty once it is trusted. */
    trustReasons: string[];
    /** Trusted project defaults, kept separate from the runtime environment. */
    workspaceVariables: Record<string, string>;
    environmentWarning?: string;
    /** Changes whenever files or settings that shape the controller change. */
    fingerprint: string;
    /** The sandbox profile used to build the current controller. */
    sandboxFingerprint?: string;
    /** True when a rebuild was deferred because a run was active. */
    stale: boolean;
    /** Bumped whenever the controller is replaced; clients resubscribe when it changes. */
    generation: number;
    unsubscribers: (() => void)[];
}

function builtIfReady(workspace: OpenWorkspace): BuiltController | undefined {
    return workspace.controllerSlot.current?.built;
}

/** Runs synchronously after all preparation, with no await before the native handoff. */
export interface SessionDispatchGuard {
    beforeDispatch: (session: Session, generation: number) => void;
}

interface MessageDispatchOptions {
    steer?: boolean;
    routeUserTurn?: boolean;
    /** Internal continuations still restore the fixed route and effort, but do not reclassify. */
    allowRouterSwitch?: boolean;
    author?: MessageAuthor;
    queue?: boolean;
    queuedMessageId?: string;
    interactive?: boolean;
    disabledTools?: readonly string[];
    images?: ChatImage[];
    mergeryPolicy?: { modeId: string; modelId: string; routerId?: string; globalAgentOnly: boolean };
}

type BeforeSend = ((session: Session) => void | Promise<void>) | SessionDispatchGuard;
type DispatchOutcome = { kind: 'started'; settled: Promise<void> } | { kind: 'busy' | 'missing' | 'handled' };

export interface WorkspaceManagerOptions {
    mastra: Mastra;
    channelSessionHooks?: ChannelSessionHooks;
    storage: MastraCompositeStore;
    memory: CompactionMemory;
    modelCapabilities?: ModelCapabilitiesStore;
    agentMemory: AgentMemory;
    mcp: McpManager;
    ollama: OllamaGateway;
    gateways: MastraModelGatewayInterface[];
    sandboxBackends?: SandboxBackendRegistry;
    includeDefaultGateways?: boolean;
    modelDisplayName?: (id: string) => string | undefined;
    providerApiKey?: (provider: string) => string | undefined;
    settings: SettingsStore;
    modelUsage: ModelUsageStore;
    appRoot: string;
    /** Folder of the runtime's own data; quick chats keep their plans here, having no workspace. */
    dataDir: string;
    diagnosticAttachmentRoot: DiagnosticAttachmentRoot;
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
            .filter((line) => /^\*\*\* (Add|Update|Delete) File: /u.test(line))
            .map((line) => line.replace(/^\*\*\* (Add|Update|Delete) File: /u, ''));
    }

    return [];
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

    for (const [category, policy] of Object.entries<PermissionPolicy | undefined>(rules.categories)) {
        if (policy) {
            await session.permissions.setForCategory({
                category: category as Parameters<typeof session.permissions.setForCategory>[0]['category'],
                policy,
            });
        }
    }
}

function reasoningModel(selection: { modelId?: string } | null | undefined): string | undefined {
    return selection?.modelId;
}

type PendingQueuedMessage = QueuedMessage & { disabledTools?: readonly string[]; images?: ChatImage[] };

/**
 * Owns one AgentController per open workspace. A workspace's controller is rebuilt whenever its customizations,
 * MCP servers or LSP servers change, which is what picks up edits to AGENTS.md, skills or agent files.
 */
export class WorkspaceManager {
    readonly #runStatus: RunStatusJournal;
    readonly #continuations = new Set<string>();
    readonly #conversationCommands = new Set<string>();
    readonly #sessionMutations = new Map<string, Promise<unknown>>();
    readonly #mutatingWorkspaces = new Map<OpenWorkspace, number>();
    readonly #dispatchedTurns = new Map<string, { count: number; workspace: OpenWorkspace }>();
    readonly #queuedMessages = new WeakMap<OpenWorkspace, Map<string, Map<string, PendingQueuedMessage>>>();
    readonly #dispatchGenerations = new WeakMap<Session, number>();
    readonly #routingAborts = new Map<string, Set<AbortController>>();
    readonly #historyWrites = new Map<string, Promise<void>>();
    readonly #titleGenerations = new Set<string>();
    readonly #options: WorkspaceManagerOptions;
    readonly #open = new Map<string, OpenWorkspace>();
    readonly #opening = new Map<string, Promise<OpenWorkspace>>();
    readonly #closing = new Map<string, Promise<void>>();
    #shuttingDown = false;
    readonly #refreshes = new WeakMap<OpenWorkspace, Promise<boolean>>();
    #notifySessions: NodeJS.Timeout | undefined;
    readonly #catalog: WorkspaceModelCatalog;
    readonly #contextReader: WorkspaceContextReader;
    readonly #stopMcpConfigWatch: () => void;
    readonly #stopMcpToolWatch: () => void;

    public constructor(options: WorkspaceManagerOptions) {
        this.#options = options;
        this.#catalog = new WorkspaceModelCatalog({
            source: () =>
                this.quick()?.controllerSlot.current?.built.controller ??
                this.#readyWorkspaces()[0]?.controllerSlot.current?.built.controller,
            applyDefaultModel: (model) => {
                for (const workspace of this.#readyWorkspaces()) {
                    workspace.built.setDefaultModel(model);
                }
            },
            settings: options.settings,
            modelUsage: options.modelUsage,
            modelCapabilities: options.modelCapabilities,
            modelDisplayName: options.modelDisplayName,
            log: options.log,
        });
        this.#contextReader = new WorkspaceContextReader({
            mastra: options.mastra,
            storage: options.storage,
            memory: options.memory,
            settings: options.settings,
            diagnosticAttachmentRoot: options.diagnosticAttachmentRoot,
            isRunning: async (workspace, threadId) => {
                const live = await workspace.built.controller.getSession(threadId);

                return this.#routingAborts.has(threadId) || Boolean(live && this.#hasActiveTurn(live, threadId));
            },
        });
        this.#runStatus = new RunStatusJournal((error) =>
            options.log.warn('Could not persist session stop status', { error: String(error) }),
        );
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
            const workspaces = [...this.#open.values(), ...this.#opening.values()];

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
        for (const workspace of this.#open.values()) {
            await this.refresh(workspace, { force: true });
        }

        runtimeEvents.emit({ type: 'workspaces-changed' });
    }

    /** The controller for chats that are not tied to a folder: user instructions and user skills only. */
    public quick(): OpenWorkspace | undefined {
        return this.#open.get(QUICK_CONTROLLER_ID);
    }

    public find(path?: string): OpenWorkspace | undefined {
        if (path === undefined) {
            return this.quick();
        }

        return this.list().find((workspace) => workspace.path === path);
    }

    public findByController(controllerId: string): OpenWorkspace | undefined {
        return [...this.#open.values()].find((workspace) => workspace.controllerId === controllerId);
    }

    public list(): OpenWorkspace[] {
        return [...this.#open.values()].filter((workspace) => workspace.path !== undefined);
    }

    /** The hooks of a workspace as the Customizations view lists them, and what was wrong with their files. */
    public static hookView(workspace: OpenWorkspace): { hooks: HookInfo[]; hookIssues: HookIssue[] } {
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

    public static info(workspace: OpenWorkspace): WorkspaceInfo {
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

    public resolveModelReference(reference: string): string | undefined {
        return this.#catalog.resolveModelReference(reference);
    }

    #register(controller: AgentController): void {
        // `Mastra` copies the controllers passed to its constructor, so later ones join its live registry here.
        this.#options.mastra.listAgentControllers()[controller.id] = controller;
        controller.__registerMastra(this.#options.mastra);
    }

    async #dispose(workspace: OpenWorkspace, kind: 'rebuilding' | 'failed' | 'closing'): Promise<void> {
        const resources = workspace.controllerSlot.detach(kind);
        workspace.toolListing = undefined;
        await this.#releaseController(workspace, resources?.built, resources?.hooks);
    }

    async #releaseController(
        workspace: OpenWorkspace,
        built: BuiltController | undefined,
        hooks: HookRuntime | undefined,
    ): Promise<void> {
        await this.#runStatus.interruptResource(
            workspace.resourceId,
            'The workspace controller was closed or rebuilt before the run finished.',
        );

        for (const unsubscribe of workspace.unsubscribers.splice(0)) {
            unsubscribe();
        }

        hooks?.destroy();

        if (!built) {
            return;
        }

        const active = built.controller.listActiveThreadRuns().filter((run) => run.resourceId === workspace.resourceId);
        await Promise.allSettled(
            active.map(async ({ threadId }) => {
                const session = await built.controller.getSession(threadId);
                await session?.abort();
            }),
        );
        const registry = this.#options.mastra.listAgentControllers();

        if (registry[workspace.controllerId] === built.controller) {
            Reflect.deleteProperty(registry, workspace.controllerId);
        }

        await built.controller.destroy().catch(() => undefined);
        await built.disposeChatSandboxes?.().catch(() => undefined);
        await built.workspace?.destroy().catch((error: unknown) => {
            this.#options.log.warn('Could not dispose workspace resources', {
                workspacePath: workspace.path,
                error: String(error),
            });
        });
        // Destroying the controller leaves its agent registered under its id, and Mastra then skips the agent of the
        // rebuilt controller, which shares that id. An agent Mastra does not know cannot use custom model gateways.
        this.#options.mastra.removeAgent(built.agent.id);
    }

    #watchSessions(workspace: OpenWorkspace, controller: AgentController): void {
        const stopWatching = controller.onSessionCreated((session) => {
            workspace.liveSessions.add(session);
            const toolNames = new Map<string, string>();
            session.subscribe((event) => {
                if (builtIfReady(workspace)?.controller !== controller) {
                    return;
                }

                this.#runStatus.event(session, event);
                const threadId = session.thread.getId();

                if (event.type === 'message_start' && threadId) {
                    this.#forgetQueuedMessage(workspace, threadId, event.message.id);
                }

                if (event.type === 'message_start' && event.message.role === 'assistant') {
                    this.#recordRoutedMessage(workspace, session, event.message.id);
                }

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

        workspace.unsubscribers.push(
            stopWatching,
            controller.onSessionDeleted((session) => {
                workspace.liveSessions.delete(session);
            }),
            () => workspace.liveSessions.clear(),
        );
    }

    #recordRoutedMessage(workspace: OpenWorkspace, session: Session, messageId: string): void {
        const threadId = session.thread.getId();

        if (!threadId) {
            return;
        }

        const previous = this.#historyWrites.get(threadId);
        const pending = Promise.resolve(previous)
            .then(async () => {
                const decision = routerDecision(await session.thread.getSettingOn({ threadId, key: ROUTER_DECISION }));

                if (!decision) {
                    return;
                }

                const saved = await session.thread.getSettingOn({ threadId, key: ROUTER_TURNS });
                const turns = routedTurnValues(saved);

                if (!turns.some((turn) => turn.messageId === messageId)) {
                    await session.thread.setSettingOn({
                        threadId,
                        key: ROUTER_TURNS,
                        value: [...turns, { messageId, decision }],
                    });
                    this.#scheduleSessionNotification(workspace.path);
                }
            })
            .catch((error: unknown) => {
                this.#options.log.warn('Could not save model router turn history', { error: String(error) });
            });

        this.#historyWrites.set(threadId, pending);
        void pending.finally(() => {
            if (this.#historyWrites.get(threadId) === pending) {
                this.#historyWrites.delete(threadId);
            }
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
            env: workspaceToolEnvironment(workspace.workspaceVariables),
            categoryOf: createToolCategoryResolver(new Set(Object.keys(workspace.mcpTools))),
            sessions: workspace.hookSessions,
            log: this.#options.log.child({ source: 'hooks' }),
            approvalOf: async (sessionId, toolName, requestContext) => {
                const built = builtIfReady(workspace);
                const session = built && (await built.controller.getSession(sessionId));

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
        return builtIfReady(workspace) && WorkspaceManager.resume(workspace, sessionId);
    }

    /**
     * Writes the transcript of a session for hooks that read `transcriptPath`, and returns its path. `undefined` when
     * the session's messages cannot be read.
     */
    async #transcript(workspace: OpenWorkspace, sessionId: string): Promise<string | undefined> {
        const controller = builtIfReady(workspace)?.controller;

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

    /**
     * Ends the sessions this process still has open, for their `sessionEnd` hooks, and stops the hooks. The hooks
     * get a moment to finish, as they would be cut off with the process.
     */
    public async shutdown(): Promise<void> {
        this.#shuttingDown = true;
        this.#stopMcpConfigWatch();
        this.#stopMcpToolWatch();
        await Promise.allSettled(this.#opening.values());

        for (const threadId of this.#routingAborts.keys()) {
            this.abortRouting(threadId);
        }

        await this.#runStatus.interruptResource(
            undefined,
            'The runtime shut down before the run finished. Review pending work before continuing.',
        );

        try {
            await this.#runStatus.flush();
        } catch (error) {
            this.#options.log.warn('Could not flush session stop status during shutdown', { error: String(error) });
        }

        const open = [...this.#open.values()];
        const ends = this.#readyWorkspaces().flatMap((workspace) =>
            workspace.hookSessions.ids().map((sessionId) => workspace.hooks.sessionEnded(sessionId, 'user_exit')),
        );

        await Promise.race([
            Promise.allSettled([...ends, ...this.#sessionMutations.values(), ...this.#historyWrites.values()]),
            new Promise<void>((resolve) => {
                setTimeout(resolve, SHUTDOWN_HOOK_GRACE_MS);
            }),
        ]);
        await Promise.allSettled([
            ...open.map(async (workspace) => {
                if (workspace.path) {
                    await this.close(workspace.path);
                } else {
                    this.#open.delete(workspace.controllerId);
                    await this.#refreshes.get(workspace)?.catch(() => undefined);
                    await this.#dispose(workspace, 'closing');
                    await this.#options.mcp.disconnect(workspace.path);
                }
            }),
            ...this.#closing.values(),
        ]);
    }

    /** After a session's first turn, replaces its placeholder title with one Mastra generates from the conversation. */
    async #generateTitle(workspace: OpenWorkspace, session: Session): Promise<void> {
        const threadId = session.thread.getId();

        if (!threadId || this.#titleGenerations.has(threadId)) {
            return;
        }

        this.#titleGenerations.add(threadId);

        try {
            const controller = workspace.built.controller;
            const thread = await controller.queryThreadById({ threadId });
            const mergery = thread?.metadata?.channel === 'mergery';

            if (!thread || thread.metadata?.htpTitled === true || isThreadTitlePinned(thread.metadata)) {
                return;
            }

            const model = this.#options.settings.get().titleModelId ?? session.model.get();

            if (!model) {
                return;
            }

            const titleMessages = async (direction: 'ASC' | 'DESC') => {
                const page = await controller.queryThreadMessages({
                    threadId,
                    resourceId: workspace.resourceId,
                    perPage: 20,
                    page: 0,
                    orderBy: { field: 'createdAt', direction },
                });

                return new MessageList()
                    .add(direction === 'DESC' ? page.messages.toReversed() : page.messages, 'memory')
                    .get.all.ui();
            };
            // A Mergery conversation is named from the first genuine assignment, not its
            // transport metadata, unrelated room history or generated background continuation.
            let messages = await titleMessages(mergery ? 'ASC' : 'DESC');

            if (!mergery && !messages.some(({ role }) => role === 'user')) {
                // The initial user request may be outside the last 20 tool/assistant records.
                messages = await titleMessages('ASC');
            }

            const assignment = mergery ? firstMergeryTitleRequest(messages) : undefined;

            if (mergery ? !assignment : !messages.some(({ role }) => role === 'user')) {
                return;
            }

            let generatedTitle: string | undefined;

            try {
                const requestContext = await session.machinery.buildRequestContext();
                const generated = await controller.getCurrentAgent(session).generateTitleFromUserMessage({
                    ...(assignment ? { message: assignment.text.slice(0, 4000) } : { messages }),
                    model,
                    requestContext,
                });

                generatedTitle = generated && trimToSnippet(generated, TITLE_SNIPPET_LENGTH);

                if (!generatedTitle || (mergery && isLegacyMergeryTitle(generatedTitle))) {
                    generatedTitle = undefined;
                }
            } catch (error) {
                this.#options.log.debug('Could not generate a session title', { error: String(error) });
            }

            // Only repair the exact old machine-written snippet, not an arbitrary title.
            const originalSnippet = assignment ? trimToSnippet(assignment.original, TITLE_SNIPPET_LENGTH) : undefined;
            const fallback =
                assignment && thread.metadata?.htpSnippet === true && thread.title === originalSnippet
                    ? trimToSnippet(assignment.text, TITLE_SNIPPET_LENGTH)
                    : undefined;
            const title = generatedTitle ?? fallback;

            if (!title) {
                return;
            }

            await this.#serializeSession(threadId, async () => {
                if (builtIfReady(workspace)?.controller !== controller || session.thread.getId() !== threadId) {
                    return;
                }

                const latest = await controller.queryThreadById({ threadId });

                if (!latest || isThreadTitlePinned(latest.metadata) || latest.metadata?.htpTitled === true) {
                    return;
                }

                if (!generatedTitle && (latest.metadata?.htpSnippet !== true || latest.title !== originalSnippet)) {
                    return;
                }

                await session.thread.rename({ title, pin: false });

                // A semantic fallback is not a model-generated title; retry on a later completed turn.
                if (generatedTitle) {
                    await session.thread.setSetting({ key: 'htpTitled', value: true });
                }
            });
        } catch (error) {
            this.#options.log.debug('Could not generate a session title', { error: String(error) });
        } finally {
            this.#titleGenerations.delete(threadId);
        }
    }

    public async renameSession(workspace: OpenWorkspace, threadId: string, title: string): Promise<void> {
        await this.#serializeSession(threadId, async () => {
            await this.#withWorkspaceMutation(workspace, async () => {
                const session = await WorkspaceManager.resume(workspace, threadId);

                if (!session) {
                    throw new RouteError('Session not found', 404);
                }

                await session.thread.rename({ title });
            });
        });
    }

    #rescan(workspace: OpenWorkspace, variables: Variables): void {
        const { copilotHome, dataDir, home } = this.#options;
        const disabled = new Set(this.#options.settings.get().disabledCustomizations);
        // What a folder's `.env` holds is the folder's business: its servers may use it once it is trusted, and the
        // servers the user configured never do.
        const { variables: workspaceVariables, ignoredReason } = readWorkspaceEnvironment(
            workspace.path,
            workspace.trusted,
        );

        if (ignoredReason && ignoredReason !== workspace.environmentWarning) {
            this.#options.log.warn('Ignored workspace .env', { workspacePath: workspace.path, reason: ignoredReason });
        }

        workspace.environmentWarning = ignoredReason;
        workspace.workspaceVariables = workspaceVariables;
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
        workspace.lspServers = workspace.lspConfig.map((server) => {
            let status: LspServerInfo['status'] = 'idle';

            if (server.disabled) {
                status = 'unavailable';
            } else if (server.error) {
                status = 'error';
            }

            return {
                name: server.name,
                scope: server.scope,
                sourceFile: server.scope === 'builtin' ? undefined : server.sourceFile,
                command: server.command,
                args: server.args,
                fileExtensions: server.fileExtensions,
                enabled: !server.disabled,
                status,
                error: server.error,
                toggleId: server.toggleId,
                disabledByUser: server.disabledByUser,
            };
        });
        workspace.fingerprint = JSON.stringify([
            workspace.customizations.fingerprint,
            workspace.mcpConfig,
            workspace.lspConfig,
            createHash('sha256').update(JSON.stringify(workspaceVariables)).digest('hex'),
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
                      ? ['a .env file with variables for this workspace']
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
        // Construct hooks only once the tools their matchers need are available.
        const hooks = this.#createHooks(workspace);
        let built: BuiltController | undefined;

        try {
            workspace.unsubscribers.push(
                this.#options.mcp.onStatus((changedPath, servers) => {
                    if (changedPath === workspace.path) {
                        workspace.mcpServers = servers;
                        runtimeEvents.emit({ type: 'mcp-status', workspacePath: workspace.path ?? '', servers });
                    }
                }),
            );
            const prepared = this.#createController(workspace, hooks, log);
            built = prepared.built;

            this.#register(built.controller);
            await built.controller.init();
            built.setDefaultModel(this.defaultModel());
            // Publish only after preparation has finished; a failed attempt must not expose a retired controller.
            await built.prepareCodeMode();
            this.#watchSessions(workspace, built.controller);
            workspace.sandboxFingerprint = prepared.sandboxFingerprint;
            workspace.generation += 1;
            workspace.stale = false;
            workspace.controllerSlot.publish({ built, hooks });
        } catch (error) {
            await this.#releaseController(workspace, built, hooks);

            throw error;
        }
    }

    #createController(
        workspace: OpenWorkspace,
        hooks: HookRuntime,
        log: Logger,
    ): { built: BuiltController; sandboxFingerprint: string } {
        const dockerSandbox = this.#options.settings.dockerSandboxFor(workspace.path);
        const sandboxProfiles = workspace.path ? this.#options.settings.get().dockerSandboxes?.profiles : undefined;
        const built = buildController({
            controllerId: workspace.controllerId,
            channelSessionHooks: this.#options.channelSessionHooks,
            workspacePath: workspace.path,
            workspaceName: workspace.name,
            environment: workspaceToolEnvironment(workspace.workspaceVariables),
            sandboxBackends: this.#options.sandboxBackends,
            defaultSandboxProfile: dockerSandbox && dockerProfileSelection(dockerSandbox),
            sandboxProfiles: workspace.path ? (sandboxProfiles ?? []).map(dockerProfileSelection) : undefined,
            gitCoAuthor: () => this.#options.settings.get().gitCoAuthor,
            systemPrompt: () => this.#options.settings.get().systemPrompt,
            systemPromptSettings: () => this.#options.settings.get(),
            executionSettings: () => this.#options.settings.get(),
            temporaryAccessEnabled: () => this.#options.settings.get().allowTemporaryDirectoryAccess === true,
            externalFolders: (includeTemporaryDirectory) =>
                this.#options.settings.externalFoldersFor(workspace.path, includeTemporaryDirectory),
            customizations: workspace.customizations,
            mcpTools: workspace.mcpTools,
            mcpSkillServers: workspace.mcpConfig.some((config) => config.enabled)
                ? () => this.#options.mcp.skillServersOf(workspace.path)
                : undefined,
            hooks,
            storage: this.#options.storage,
            memory: this.#options.memory,
            modelCapabilities: this.#options.modelCapabilities,
            agentMemory: this.#options.agentMemory,
            appVersion: this.#options.appVersion,
            defaultPermissions: permissionRulesFor(this.#options.settings.get().permissionPreset),
            gateways: this.#options.gateways,
            includeDefaultGateways: this.#options.includeDefaultGateways,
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
            subagentModels: () => this.models({ timeoutMs: CATALOG_WAIT_MS }),
            offerHandoff: async (offer, link, signal) => {
                const current = builtIfReady(workspace);
                const session = await current?.controller.getSession(link.sessionId);

                if (!session || builtIfReady(workspace) !== current) {
                    return false;
                }

                if (session.thread.getId() !== link.threadId || session.identity.getResourceId() !== link.resourceId) {
                    return false;
                }

                return this.#runStatus.offerHandoff(session, link.session.modeId, offer, signal);
            },
            codeMode: () => this.#options.settings.get().codeMode === true,
            log,
        });

        return { built, sandboxFingerprint: JSON.stringify([dockerSandbox, sandboxProfiles]) };
    }

    /**
     * What each mode and custom agent of a workspace is given, as a run of it would be. It is asked of the controller
     * the first time it is wanted, and kept for as long as that controller lives. The tools can only change with
     * what the controller is rebuilt from (the custom agents, the MCP servers and their tools), and a rebuild makes
     * a new workspace state, which starts without a listing.
     */
    public async toolListing(workspace: OpenWorkspace): Promise<ToolListing> {
        if (workspace.toolListing?.ok && !this.#refreshes.has(workspace)) {
            return workspace.toolListing;
        }

        // Assembling the tools asks the agent for a model, and which model that is awaits the model catalog, whose
        // first load may have to download it.
        await this.#catalog.waitForToolListing();

        for (;;) {
            const refresh = this.#refreshes.get(workspace);

            if (refresh) {
                await refresh;
                continue;
            }

            if (workspace.toolListing?.ok) {
                return workspace.toolListing;
            }

            const built = builtIfReady(workspace);

            if (!built || this.#open.get(workspace.controllerId) !== workspace) {
                return { ok: false, reason: 'failed', detail: 'The workspace is not open' };
            }

            const listing = await listTools(built.controller, {
                modelId: this.defaultModel(),
                categoryOf: createToolCategoryResolver(new Set(Object.keys(workspace.mcpTools))),
            });

            // MCP discovery can replace the controller during the listing. Retry with the current controller.
            if (builtIfReady(workspace) !== built || this.#refreshes.has(workspace)) {
                continue;
            }

            if (listing.ok && listing.modes.every((mode) => !mode.listingFailed)) {
                workspace.toolListing = listing;
            }

            return listing;
        }
    }

    #readyWorkspaces(): OpenWorkspace[] {
        return [...this.#open.values()].filter((workspace) => builtIfReady(workspace));
    }

    public defaultModel(): string | undefined {
        return this.#catalog.defaultModel();
    }

    /**
     * Returns the runtime-wide model catalog. The default wait is unbounded; a finite timeout returns known results.
     * Explicit refresh invalidates the controller's cached discovery.
     */
    public async models(options: { timeoutMs?: number; refresh?: boolean } = {}): Promise<CatalogModel[]> {
        return this.#catalog.models(options);
    }

    /** Records one accepted draft picker choice; session creation must not count the same choice again. */
    public async recordModelSelection(modelId: string): Promise<void> {
        await this.#catalog.recordModelSelection(modelId);
    }

    public async setCustomizationEnabled(id: string, enabled: boolean): Promise<void> {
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

        for (const workspace of this.#open.values()) {
            await this.refresh(workspace);
        }
    }

    /** Rescans a workspace and rebuilds its controller when something changed. Returns whether it was rebuilt. */
    public async refresh(workspace: OpenWorkspace, options: { force?: boolean } = {}): Promise<boolean> {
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

    #sandboxChanged(workspace: OpenWorkspace): boolean {
        return (
            workspace.sandboxFingerprint !==
            JSON.stringify([
                this.#options.settings.dockerSandboxFor(workspace.path),
                workspace.path ? this.#options.settings.get().dockerSandboxes?.profiles : undefined,
            ])
        );
    }

    #workspaceActivity(
        workspace: OpenWorkspace,
    ): 'pending question or permission prompt' | 'active session' | undefined {
        // A suspension can outlive the shared run index. Resume arms the session before consuming the suspension.
        let running = false;

        for (const session of workspace.liveSessions) {
            if (session.suspensions.hasPending() || session.approval.isArmed()) {
                return 'pending question or permission prompt';
            }

            running ||= session.run.isRunning();
        }

        if (
            running ||
            this.#mutatingWorkspaces.has(workspace) ||
            [...this.#dispatchedTurns.values()].some((entry) => entry.workspace === workspace) ||
            builtIfReady(workspace)
                ?.controller.listActiveThreadRuns()
                .some((run) => run.resourceId === workspace.resourceId)
        ) {
            return 'active session';
        }

        return undefined;
    }

    public assertSandboxSettingsCanChange(settings: DockerSandboxSettings): void {
        const current = this.#options.settings.get().dockerSandboxes;
        const profilesChanged = JSON.stringify(current?.profiles) !== JSON.stringify(settings.profiles);

        for (const workspace of this.#readyWorkspaces()) {
            if (!workspace.path) {
                continue;
            }

            const previous = current?.assignments.find((entry) => entry.workspacePath === workspace.path);
            const next = settings.assignments.find((entry) => entry.workspacePath === workspace.path);

            if ((profilesChanged || previous?.profileId !== next?.profileId) && this.#workspaceActivity(workspace)) {
                throw new RouteError(
                    'Finish active runs or answer or cancel pending questions and permission prompts before changing sandbox settings.',
                    409,
                );
            }
        }
    }

    /** A deferred rebuild must not start another run with outdated customizations. */
    #requireCurrentController(workspace: OpenWorkspace, activeThreadId?: string): void {
        workspace.controllerSlot.require();

        if (!workspace.stale) {
            return;
        }

        if (
            activeThreadId !== undefined &&
            (this.#dispatchedTurns.has(activeThreadId) ||
                workspace.built.controller
                    .listActiveThreadRuns()
                    .some((run) => run.resourceId === workspace.resourceId && run.threadId === activeThreadId))
        ) {
            return;
        }

        const changed = this.#sandboxChanged(workspace) ? 'sandbox settings' : 'customizations';
        const nextStep =
            this.#workspaceActivity(workspace) === 'pending question or permission prompt'
                ? 'Answer or cancel pending questions and permission prompts, then try again.'
                : 'Wait for active sessions to finish and try again.';

        throw new RouteError(`Workspace ${changed} have changed. ${nextStep}`, 409);
    }

    async #refresh(workspace: OpenWorkspace, options: { force?: boolean }): Promise<boolean> {
        if (this.#shuttingDown || this.#open.get(workspace.controllerId) !== workspace) {
            return false;
        }

        const variables = WorkspaceManager.#variablesFor(workspace);
        const branch = workspace.path && workspace.isGitRepo ? await gitBranch(workspace.path) : undefined;
        const refreshedWorkspace = workspace;
        refreshedWorkspace.branch = branch;
        const before = workspace.fingerprint;
        this.#rescan(workspace, variables);

        if (
            !options.force &&
            builtIfReady(workspace) &&
            !workspace.stale &&
            !this.#sandboxChanged(workspace) &&
            before === workspace.fingerprint
        ) {
            return false;
        }

        // Mastra's run registry is shared by controllers using the same pubsub. Only this
        // workspace's resource can prevent replacing its controller.
        const activity = this.#workspaceActivity(workspace);

        if (activity) {
            // Never interrupt a running agent; the next send or periodic refresh picks the change up.
            if (!workspace.stale) {
                this.#options.log.info('Deferred workspace controller rebuild', {
                    workspacePath: workspace.path,
                    reason: activity,
                });
            }

            workspace.stale = true;

            return false;
        }

        workspace.stale = true;
        const previousGeneration = workspace.generation;
        this.#options.log.info('Rebuilding workspace controller', {
            workspacePath: workspace.path,
            previousGeneration,
        });

        try {
            await this.#dispose(workspace, 'rebuilding');
            await this.#build(workspace);
        } catch (error) {
            workspace.controllerSlot.detach('failed');
            workspace.stale = true;
            workspace.mcpFingerprint = '';
            await this.#options.mcp.disconnect(workspace.path).catch((failure: unknown) => {
                this.#options.log.warn('Could not disconnect MCP after a failed rebuild', { error: String(failure) });
            });
            this.#options.log.warn('Workspace controller rebuild failed', {
                workspacePath: workspace.path,
                previousGeneration,
            });

            throw error;
        }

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
            personalities: [],
            hooks: emptyHookSet(),
            agentHooks: new Map<string, HookConfig[]>(),
            modelRouters: [],
            modelRouterIssues: [],
            fingerprint: '',
        };
        const workspace: OpenWorkspace = {
            path,
            name,
            controllerId: keyFor(path),
            resourceId: path ? `ws:${path}` : QUICK_CONTROLLER_ID,
            controllerSlot: new ControllerSlot(),
            get built() {
                return this.controllerSlot.require().built;
            },
            get hooks() {
                return this.controllerSlot.require().hooks;
            },
            hookSessions: new HookSessions(),
            liveSessions: new Set(),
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
            workspaceVariables: {},
            fingerprint: '',
            stale: false,
            generation: 0,
            unsubscribers: [],
        };

        try {
            this.#rescan(workspace, WorkspaceManager.#variablesFor(workspace));
            await this.#build(workspace, backgroundMcp);
        } catch (error) {
            await this.#dispose(workspace, 'failed');
            await this.#options.mcp.disconnect(workspace.path);

            throw error;
        }

        this.#open.set(workspace.controllerId, workspace);
        // Catalog discovery needs an initialized controller, but opening a folder doesn't wait for it.
        this.#catalog.start();

        if (path) {
            this.#options.settings.rememberWorkspace(path);
        }

        runtimeEvents.emit({ type: 'workspaces-changed' });

        return workspace;
    }

    /** Opens a folder, or makes sure the no-workspace "quick" controller exists when called without a path. */
    public async open(
        inputPath?: string,
        options: { trusted?: boolean; backgroundMcp?: boolean } = {},
    ): Promise<OpenWorkspace> {
        const path = inputPath === undefined ? undefined : await realpath(inputPath);

        if (path !== undefined && !(await stat(path)).isDirectory()) {
            throw new Error(`Not a folder: ${inputPath}`);
        }

        const key = keyFor(path);

        while (this.#closing.has(key)) {
            await this.#closing.get(key);
        }

        if (this.#shuttingDown) {
            throw new RouteError('The runtime is shutting down.', 503);
        }

        const existing = this.#open.get(key) ?? this.#opening.get(key);

        if (existing) {
            const ready = await existing;

            if (path !== undefined && options.trusted !== undefined && options.trusted !== ready.trusted) {
                return this.setTrusted(path, options.trusted);
            }

            if (!builtIfReady(ready)) {
                await this.refresh(ready);
            }

            return ready;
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

    public async close(path: string): Promise<void> {
        const key = keyFor(path);
        const existing = this.#closing.get(key);

        if (existing) {
            await existing;

            return;
        }

        const closing = this.#close(path, key);
        this.#closing.set(key, closing);

        try {
            await closing;
        } finally {
            this.#closing.delete(key);
        }
    }

    async #close(path: string, key: string): Promise<void> {
        await this.#opening.get(key)?.catch(() => undefined);
        const workspace = this.find(path);

        if (!workspace?.path) {
            return;
        }

        this.#open.delete(workspace.controllerId);
        await this.#refreshes.get(workspace)?.catch(() => undefined);
        const threads =
            (await builtIfReady(workspace)
                ?.controller.queryThreads({ resourceId: workspace.resourceId })
                .catch(() => [])) ?? [];

        for (const { id } of threads) {
            this.abortRouting(id);
        }

        await Promise.allSettled(
            threads
                .flatMap(({ id }) => [this.#sessionMutations.get(id), this.#historyWrites.get(id)])
                .filter((pending) => pending !== undefined),
        );

        await this.#dispose(workspace, 'closing');
        await this.#options.mcp.disconnect(workspace.path);
        runtimeEvents.emit({ type: 'workspaces-changed' });
    }

    /** Records that the user does or does not trust the folder, and applies or takes back everything it defines. */
    public async setTrusted(path: string, trusted: boolean): Promise<OpenWorkspace> {
        const workspace = this.find(path);

        if (!workspace?.path) {
            throw new Error('Workspace is not open');
        }

        if (workspace.trusted && !trusted && this.#workspaceActivity(workspace)) {
            throw new RouteError(
                'Finish active runs or answer or cancel pending questions and permission prompts before revoking workspace trust.',
                409,
            );
        }

        const others = this.#options.settings.get().trustedWorkspaces.filter((entry) => entry !== workspace.path);
        this.#options.settings.update({ trustedWorkspaces: trusted ? [...others, workspace.path] : others });
        workspace.trusted = trusted;
        await this.refresh(workspace, { force: true });

        return workspace;
    }

    /** Discover saved history without opening folders or requiring any execution controller to be ready. */
    public async allSessions(): Promise<SessionSummary[]> {
        const memory = await this.#options.storage.getStore('memory');

        if (!memory) {
            throw new RouteError('Saved session history is unavailable.', 503);
        }

        // Match AgentController.queryThreads' default projection: forked subagents are not sidebar sessions.
        const { threads } = await memory.listThreads({
            perPage: false,
            orderBy: { field: 'updatedAt', direction: 'DESC' },
        });
        const summaries: SessionSummary[] = [];

        for (const thread of threads) {
            const path = thread.resourceId.startsWith('ws:') ? thread.resourceId.slice(3) : undefined;

            if (thread.metadata?.forkedSubagent === true || (thread.resourceId !== QUICK_CONTROLLER_ID && !path)) {
                continue;
            }

            const workspace = path ? this.find(path) : this.quick();
            const live = workspace && (await WorkspaceManager.#liveIfCurrent(workspace, thread.id));
            summaries.push(WorkspaceManager.#sessionSummary(thread, path, live));
        }

        return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }

    /** A read may overlap retirement. Only a still-current controller can enrich saved history. */
    static async #liveIfCurrent(workspace: OpenWorkspace, threadId: string): Promise<Session | undefined> {
        const built = builtIfReady(workspace);

        if (!built) {
            return undefined;
        }

        try {
            const live = await built.controller.getSession(threadId);

            if (
                builtIfReady(workspace) === built &&
                live?.thread.getId() === threadId &&
                live.identity.getResourceId() === workspace.resourceId
            ) {
                return live;
            }
        } catch (error) {
            if (builtIfReady(workspace) === built) {
                throw error;
            }
        }

        return undefined;
    }

    static #sessionSummary(
        thread: Awaited<ReturnType<AgentController['queryThreads']>>[number],
        workspacePath: string | undefined,
        live: Session | undefined,
    ): SessionSummary {
        const metadata = thread.metadata ?? {};

        return {
            id: thread.id,
            workspacePath,
            title: firstNonEmpty(thread.title, 'New session'),
            status: live ? sessionStatus(live) : 'idle',
            modeId: typeof metadata.currentModeId === 'string' ? metadata.currentModeId : undefined,
            modelId: typeof metadata.currentModelId === 'string' ? metadata.currentModelId : undefined,
            selection: selectionValue(metadata[MODEL_SELECTION]),
            routingDecision: routerDecision(metadata[ROUTER_DECISION]),
            reasoning: reasoningSelection.safeParse(metadata[REASONING_SETTING]).data,
            sandboxProfileId: chatSandboxSelection.safeParse(metadata[CHAT_SANDBOX_SETTING]).data,
            daybreakModelId: typeof metadata[DAYBREAK_SETTING] === 'string' ? metadata[DAYBREAK_SETTING] : undefined,
            externalHostFilesApproved:
                workspacePath && metadata[EXTERNAL_HOST_FILES_SETTING] === true ? true : undefined,
            createdAt: thread.createdAt.toISOString(),
            updatedAt: thread.updatedAt.toISOString(),
            done: metadata.htpDone === true,
        };
    }

    public static async sessions(workspace: OpenWorkspace): Promise<SessionSummary[]> {
        const { controller } = workspace.built;
        const summaries: SessionSummary[] = [];

        for (const thread of await controller.queryThreads({ resourceId: workspace.resourceId })) {
            const live = await controller.getSession(thread.id);
            summaries.push(WorkspaceManager.#sessionSummary(thread, workspace.path, live));
        }

        return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }

    /** Live session for a stored thread, recreated from storage when the runtime restarted in between. */
    public static async resume(workspace: OpenWorkspace, threadId: string): Promise<Session | undefined> {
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

    public async createSession(
        request: CreateSessionRequest,
        tags?: Record<string, string>,
        options?: { applyDesktopExternalHostFileDefault?: boolean },
    ): Promise<SessionSummary> {
        const workspace = request.workspacePath ? this.find(request.workspacePath) : this.quick();

        if (!workspace) {
            throw new Error('Open the workspace before starting a session in it');
        }

        if (
            request.externalHostFilesApproved !== undefined &&
            (typeof request.externalHostFilesApproved !== 'boolean' ||
                (request.externalHostFilesApproved && request.permissions !== 'allow-all'))
        ) {
            throw new RouteError('External host file approval requires an explicit Allow All preset.', 400);
        }

        const sandboxProfileId =
            request.sandboxProfileId === undefined
                ? undefined
                : this.#validateChatSandbox(workspace, request.sandboxProfileId);

        await this.refresh(workspace);
        this.#requireCurrentController(workspace);
        // Without a named model there is nothing to choose from until the catalog has loaded at least once.
        const selection =
            selectionValue(request.selection) ??
            (request.modelId ? { kind: 'model' as const, modelId: request.modelId } : undefined);

        if (request.selection !== undefined && !selectionValue(request.selection)) {
            throw new RouteError('Invalid model selection.', 400);
        }

        let models = await this.models({ timeoutMs: selection ? CATALOG_WAIT_MS : 0 });

        if (models.length === 0 && !request.modelId && this.#catalog.hasLoad) {
            models = await this.models();
        }

        this.#requireCurrentController(workspace);
        // A custom agent runs on the model its file names unless the session is started on one of its own.
        const disabledAgent = workspace.customizations.agents.some(
            (agent) => agent.id === request.modeId && agent.disabledByUser,
        );
        const mode =
            tags?.channel === 'mergery' && request.modeId
                ? requireMergeryMode(workspace, request.modeId, tags.mergeryGlobalAgentOnly === 'true')
                : workspace.built.modes.find((candidate) => candidate.id === (disabledAgent ? 'ask' : request.modeId));
        const router =
            selection?.kind === 'router' ? WorkspaceManager.#selectedRouter(workspace, selection.routerId) : undefined;
        let modelId: string;

        if (router) {
            modelId = WorkspaceManager.#routerPlaceholder(router, models);
        } else {
            modelId =
                (selection ? undefined : mode?.defaultModelId) ??
                this.#catalog.sessionModel(selection?.kind === 'model' ? selection.modelId : undefined);
        }

        const selected = request.reasoning;

        if (router && selected !== undefined) {
            throw new RouteError('The router controls reasoning effort.', 400);
        }

        if (selected !== undefined) {
            if (reasoningModel(selected) !== modelId) {
                throw new RouteError('The model changed before its reasoning effort was saved', 409);
            }

            validateEffort(
                modelId,
                selected.effort,
                this.#options.modelCapabilities?.current().get(modelId)?.reasoningEfforts,
            );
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

        if (router) {
            await session.thread.setSetting({ key: ROUTER_SNAPSHOT, value: router });
        }

        if (selection) {
            await session.thread.setSetting({
                key: MODEL_SELECTION,
                value: selection.kind === 'model' ? { kind: 'model', modelId } : selection,
            });
        }

        if (selected) {
            await session.thread.setSetting({ key: REASONING_SETTING, value: selected });
        }

        if (sandboxProfileId !== undefined) {
            await session.thread.setSetting({ key: CHAT_SANDBOX_SETTING, value: sandboxProfileId });
        }

        const settings = this.#options.settings.get();
        const preset = request.permissions ?? settings.permissionPreset;
        await applyPermissions(session, preset);

        if (
            workspace.path &&
            preset === 'allow-all' &&
            (request.permissions === undefined
                ? options?.applyDesktopExternalHostFileDefault === true &&
                  settings.allowExternalHostFilesByDefault === true
                : request.externalHostFilesApproved === true)
        ) {
            await session.thread.setSetting({ key: EXTERNAL_HOST_FILES_SETTING, value: true });
        }

        const summary = (await WorkspaceManager.sessions(workspace)).find((candidate) => candidate.id === id);

        if (!summary) {
            throw new Error('The session could not be created');
        }

        // A session begins when it is created: its hooks may add context to it, or send a prompt of their own.
        await workspace.hooks.sessionStarted(id, 'startup');
        runtimeEvents.emit({ type: 'sessions-changed', workspacePath: workspace.path });

        return summary;
    }

    static #selectedRouter(workspace: OpenWorkspace, routerId: string): ModelRouterDefinition {
        const router = workspace.customizations.modelRouters.find((candidate) => candidate.id === routerId);

        if (!router) {
            throw new RouteError('The selected model router is not available. Choose another router or model.', 400);
        }

        return router;
    }

    static #routerPlaceholder(router: ModelRouterDefinition, models: CatalogModel[]): string {
        const first = eligibleModelRoutes(router, models).eligible.at(0);

        if (!first) {
            throw new RouteError(
                `No eligible model is available for router "${router.displayName}". Check its model preferences and provider credentials.`,
                400,
            );
        }

        return first.modelId;
    }

    async #serializeSession<T>(threadId: string, action: () => Promise<T>): Promise<T> {
        const previous = this.#sessionMutations.get(threadId);
        const pending = Promise.resolve(previous)
            .catch(() => undefined)
            .then(action);

        this.#sessionMutations.set(threadId, pending);

        try {
            return await pending;
        } finally {
            if (this.#sessionMutations.get(threadId) === pending) {
                this.#sessionMutations.delete(threadId);
            }
        }
    }

    async #withWorkspaceMutation<T>(workspace: OpenWorkspace, action: () => Promise<T>): Promise<T> {
        if (this.#open.get(workspace.controllerId) !== workspace) {
            throw new RouteError('Workspace is not open.', 404);
        }

        this.#mutatingWorkspaces.set(workspace, (this.#mutatingWorkspaces.get(workspace) ?? 0) + 1);

        try {
            return await action();
        } finally {
            const count = (this.#mutatingWorkspaces.get(workspace) ?? 1) - 1;

            if (count) {
                this.#mutatingWorkspaces.set(workspace, count);
            } else {
                this.#mutatingWorkspaces.delete(workspace);
            }
        }
    }

    #hasActiveTurn(session: Session, threadId: string): boolean {
        return (
            this.#dispatchedTurns.has(threadId) ||
            session.run.isRunning() ||
            !!session.run.getRunId() ||
            session.suspensions.hasPending() ||
            session.approval.isArmed() ||
            session.displayState.get().queuedFollowUps > 0
        );
    }

    async #sessionForMutation(workspace: OpenWorkspace, threadId: string): Promise<Session> {
        if (this.#conversationCommands.has(threadId)) {
            throw new RouteError('Wait for the current conversation command to finish.', 409);
        }

        const session = await WorkspaceManager.resume(workspace, threadId);

        if (!session) {
            throw new RouteError('Session not found', 404);
        }

        if (this.#hasActiveTurn(session, threadId)) {
            throw new RouteError('Wait for the current action to finish.', 409);
        }

        await this.#historyWrites.get(threadId);

        return session;
    }

    public async selectModel(
        workspace: OpenWorkspace,
        threadId: string,
        requested: ModelSelection,
        options: { thinkingLevel?: AgentControllerThinkingLevel; implicit?: boolean } = {},
    ): Promise<void> {
        const selection = selectionValue(requested);

        if (!selection) {
            throw new RouteError('Invalid model selection.', 400);
        }

        await this.#serializeSession(threadId, async () => {
            await this.refresh(workspace);
            this.#requireCurrentController(workspace, threadId);
            await this.#withWorkspaceMutation(workspace, async () => {
                const session = await this.#sessionForMutation(workspace, threadId);
                const previous = selectionValue(await session.thread.getSetting({ key: MODEL_SELECTION }));

                if (options.implicit && (previous || selection.kind !== 'model')) {
                    return;
                }

                if (
                    selection.kind === 'router' &&
                    previous?.kind === 'router' &&
                    previous.routerId === selection.routerId
                ) {
                    return;
                }

                const models = await this.models({ timeoutMs: CATALOG_WAIT_MS });
                const router =
                    selection.kind === 'router'
                        ? WorkspaceManager.#selectedRouter(workspace, selection.routerId)
                        : undefined;
                let modelId: string;

                if (router) {
                    modelId = WorkspaceManager.#routerPlaceholder(router, models);
                } else {
                    modelId = this.#catalog.sessionModel(selection.kind === 'model' ? selection.modelId : undefined);
                }

                const changed = session.model.get() !== modelId;

                if (this.#hasActiveTurn(session, threadId)) {
                    throw new RouteError('Wait for the current action to finish.', 409);
                }

                if (changed || options.thinkingLevel !== undefined) {
                    await session.model.switch(modelId, { thinkingLevel: options.thinkingLevel });
                }

                // Clearing or replacing a router removes its guidance and its reasoning override, even when the
                // placeholder or manually selected model happens to be the same concrete model.
                if (changed || router || previous?.kind === 'router') {
                    await session.thread.setSetting({ key: REASONING_SETTING, value: null });
                }

                if (router) {
                    // The router owns reasoning. Clear Mastra's separate SDK thinking-level preference as well.
                    await session.state.set({ thinkingLevel: undefined });
                }

                await session.thread.deleteSetting({ key: ROUTER_DECISION });

                if (router) {
                    await session.thread.setSetting({ key: ROUTER_SNAPSHOT, value: router });
                } else {
                    await session.thread.deleteSetting({ key: ROUTER_SNAPSHOT });
                }

                if (!options.implicit) {
                    await session.thread.setSetting({
                        key: MODEL_SELECTION,
                        value: selection.kind === 'model' ? { kind: 'model', modelId } : selection,
                    });

                    if (selection.kind === 'model') {
                        this.#catalog.trackModelSelection(modelId);
                    }
                }

                runtimeEvents.emit({ type: 'sessions-changed', workspacePath: workspace.path });
            });
        });
    }

    public async routing(
        workspace: OpenWorkspace,
        threadId: string,
    ): Promise<{
        selection?: ModelSelection;
        decision?: ModelRouterDecision;
        turns: RoutedTurn[];
    }> {
        await this.#historyWrites.get(threadId);
        const thread = await workspace.built.controller.queryThreadById({ threadId });

        if (thread?.resourceId !== workspace.resourceId) {
            throw new RouteError('Session not found', 404);
        }

        const metadata = thread.metadata ?? {};
        const turns = metadata[ROUTER_TURNS];

        return {
            selection: selectionValue(metadata[MODEL_SELECTION]),
            decision: routerDecision(metadata[ROUTER_DECISION]),
            turns: routedTurnValues(turns),
        };
    }

    /** Cancel routing/pre-dispatch without allowing classifier failure to trigger a fallback. */
    public abortRouting(threadId: string): void {
        for (const controller of this.#routingAborts.get(threadId) ?? []) {
            controller.abort();
        }
    }

    public isRouting(threadId: string): boolean {
        return this.#routingAborts.has(threadId) || this.#sessionMutations.has(threadId);
    }

    async #classifyAgentMode(
        workspace: OpenWorkspace,
        session: Session,
        threadId: string,
        content: string,
        signal: AbortSignal,
    ): Promise<string | undefined> {
        if (session.mode.get() !== 'agent-router') {
            return undefined;
        }

        if (this.#hasActiveTurn(session, threadId)) {
            throw new RouteError('Wait for the current action to finish before selecting an agent.', 409);
        }

        const classifier = createRouterClassifier(
            this.#options.settings.get().agentRouterClassifierModelId,
            this.#options.providerApiKey,
            'agent-router',
        );

        if (!classifier) {
            throw new RouteError('Choose an Agent Router classifier model in Settings → Models.', 400);
        }

        const excluded = new Set(
            workspace.customizations.agents.filter((agent) => agent.disableModelInvocation).map((agent) => agent.id),
        );
        const criteria = Object.fromEntries(
            workspace.built.modes
                .filter((mode) => mode.id !== 'agent-router' && !excluded.has(mode.id))
                .map((mode) => [mode.id, `${mode.name ?? mode.id}: ${mode.description ?? ''}`]),
        );

        return classifyAgentMode(classifier, content, criteria, signal);
    }

    async #automaticRouterContext(
        workspace: OpenWorkspace,
        session: Session,
        threadId: string,
        router: ModelRouterDefinition,
        current: ModelRouterDecision,
        models: CatalogModel[],
        content: string,
    ) {
        const store = await this.#options.storage.getStore('memory');

        if (!store) {
            throw new Error('Routing history is unavailable.');
        }

        const { messages } = await store.listMessages({
            threadId,
            resourceId: workspace.resourceId,
            page: 0,
            perPage: 48,
            orderBy: { field: 'createdAt', direction: 'DESC' },
            includeTotal: false,
        });
        const history = routerHistory(
            messages.toSorted((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
            routedTurnValues(await session.thread.getSetting({ key: ROUTER_TURNS })),
            current,
            threadId,
            workspace.resourceId,
        );
        const candidates = new Set(
            eligibleModelRoutes(router, models).eligible.flatMap(({ availableModelIds }) => availableModelIds),
        );
        const budgets = new Map(
            await Promise.all(
                [...candidates].map(async (id) => [id, await this.#options.memory.routingInputBudget(id)] as const),
            ),
        );
        let requiredContextTokens: number | undefined;

        if ([...budgets.values()].some((budget) => budget !== undefined)) {
            const usage = await this.#options.memory.contextWindow(threadId, workspace.resourceId, current.modelId);
            // UTF-8 bytes give a conservative bound for incoming text tokens. Existing retained
            // memory is estimated locally; this is only an eligibility guard, not a full prompt count.
            requiredContextTokens = usage.estimatedTokens + Buffer.byteLength(content, 'utf8');
        }

        return {
            history,
            models: models.map((model) => ({ ...model, routingInputBudget: budgets.get(model.id) })),
            requiredContextTokens,
        };
    }

    #validateMessageImages(modelId: string | undefined, hasImages: boolean): void {
        if (!hasImages || !modelId) {
            return;
        }

        const modalities = this.#options.modelCapabilities?.current().get(modelId)?.inputModalities;

        if (modalities && !modalities.includes('image')) {
            throw new RouteError(`Model ${modelId} is configured for text input only.`, 400);
        }
    }

    async #resolveRouterForTurn(
        workspace: OpenWorkspace,
        session: Session,
        threadId: string,
        content: string,
        signal: AbortSignal,
        allowSwitch = true,
        hasImages = false,
    ): Promise<ModelRouterDecision | undefined> {
        const selection = selectionValue(await session.thread.getSetting({ key: MODEL_SELECTION }));

        if (selection?.kind !== 'router') {
            return undefined;
        }

        const current = routerDecision(await session.thread.getSetting({ key: ROUTER_DECISION }));

        if (this.#hasActiveTurn(session, threadId)) {
            if (current) {
                this.#validateMessageImages(current.modelId, hasImages);

                return current;
            }

            throw new RouteError('Wait for the current action to finish before routing a user message.', 409);
        }

        const router = (await session.thread.getSetting({ key: ROUTER_SNAPSHOT })) as ModelRouterDefinition | undefined;

        if (router?.id !== selection.routerId) {
            throw new RouteError('The saved router definition is missing. Choose the router again.', 409);
        }

        const models = await this.models({ refresh: true, timeoutMs: CATALOG_WAIT_MS });
        signal.throwIfAborted();
        await this.#historyWrites.get(threadId);
        const automatic = current && allowSwitch && automaticModelRouting(router.switching);
        let decision: ModelRouterDecision;

        if (current && !automatic) {
            decision = resolveFixedModelRouter({ router, models, decision: current });
        } else {
            let context:
                | {
                      history: ReturnType<typeof routerHistory>;
                      models: (CatalogModel & { routingInputBudget?: number })[];
                      requiredContextTokens?: number;
                  }
                | undefined;
            let historyUnavailable = false;

            const { eligible } = eligibleModelRoutes(router, models);

            if (
                current &&
                eligible.length > 0 &&
                (eligible.length > 1 ||
                    eligible[0].route.name !== current.routeName ||
                    eligible[0].availableModelIds.length > 1)
            ) {
                try {
                    context = await this.#automaticRouterContext(
                        workspace,
                        session,
                        threadId,
                        router,
                        current,
                        models,
                        content,
                    );
                } catch (error) {
                    this.#options.log.warn('Could not read automatic model router context', { error: String(error) });
                    historyUnavailable = true;
                }
            }

            signal.throwIfAborted();
            decision = await resolveModelRouter({
                router,
                models: context?.models ?? models,
                current,
                history: context?.history,
                historyUnavailable,
                requiredContextTokens: context?.requiredContextTokens,
                message: content,
                classifier: () =>
                    createRouterClassifier(
                        this.#options.settings.get().classifierModelId,
                        this.#options.providerApiKey,
                    ),
                signal,
            });
        }

        signal.throwIfAborted();

        if (this.#hasActiveTurn(session, threadId)) {
            if (current?.modelId && session.model.get() === current.modelId) {
                this.#validateMessageImages(current.modelId, hasImages);

                return current;
            }

            throw new RouteError('Wait for the current action to finish before routing a user message.', 409);
        }

        // Reject an unsupported image before changing the concrete model, reasoning or persisted route.
        this.#validateMessageImages(decision.modelId, hasImages);

        if (session.model.get() !== decision.modelId) {
            await session.model.switch(decision.modelId);
        }

        // A route with no effort uses provider defaults, not a previously chosen manual or routed effort.
        await session.thread.setSetting({
            key: REASONING_SETTING,
            value: decision.effort === undefined ? null : { modelId: decision.modelId, effort: decision.effort },
        });
        await session.thread.setSetting({ key: ROUTER_DECISION, value: decision });
        runtimeEvents.emit({ type: 'sessions-changed', workspacePath: workspace.path });

        if (current?.modelId !== decision.modelId) {
            this.#options.log.info('Model router resolved', {
                routerId: decision.routerId,
                routeName: decision.routeName,
                modelId: decision.modelId,
                effort: decision.effort,
                fallbackReason: decision.fallbackReason,
                classification: decision.classification,
            });
        }

        return decision;
    }

    #validateChatSandbox(workspace: OpenWorkspace, value: unknown): string | null {
        const selection = chatSandboxSelection.safeParse(value);

        if (
            !workspace.path ||
            !selection.success ||
            (selection.data !== null &&
                !this.#options.settings.get().dockerSandboxes?.profiles.some(({ id }) => id === selection.data))
        ) {
            throw new RouteError('Choose an available sandbox for a workspace chat.', 400);
        }

        return selection.data;
    }

    public async setChatSandbox(workspace: OpenWorkspace, threadId: string, value: unknown): Promise<void> {
        await this.#serializeSession(threadId, () =>
            this.#withWorkspaceMutation(workspace, async () => {
                const session = await this.#sessionForMutation(workspace, threadId);
                const selection =
                    value === 'workspace' && workspace.path ? value : this.#validateChatSandbox(workspace, value);
                const current = await session.thread.getSetting({ key: CHAT_SANDBOX_SETTING });

                if (selection === (current === undefined ? 'workspace' : current)) {
                    return;
                }

                await session.thread.setSetting({ key: CHAT_SANDBOX_SETTING, value: selection });
                await workspace.built.releaseChatSandbox?.(threadId);
                runtimeEvents.emit({ type: 'sessions-changed', workspacePath: workspace.path });
            }),
        );
    }

    public async setPermissionPreset(workspace: OpenWorkspace, threadId: string, preset: unknown) {
        if (preset !== 'manual' && preset !== 'allow-all') {
            throw new RouteError('Choose a valid permission preset.', 400);
        }

        return this.#serializeSession(threadId, () =>
            this.#withWorkspaceMutation(workspace, async () => {
                const session = await WorkspaceManager.resume(workspace, threadId);

                if (!session) {
                    throw new RouteError('Session not found', 404);
                }

                // Revoke first for Manual. Only grant after all native policy
                // writes succeed; a partial failure must not expand host access.
                const approved = workspace.path !== undefined && preset === 'allow-all';

                if (!approved) {
                    await session.thread.setSetting({ key: EXTERNAL_HOST_FILES_SETTING, value: false });
                }

                await applyPermissions(session, preset);

                if (approved) {
                    await session.thread.setSetting({ key: EXTERNAL_HOST_FILES_SETTING, value: true });
                }

                runtimeEvents.emit({ type: 'sessions-changed', workspacePath: workspace.path });

                return { rules: session.permissions.getRules(), externalHostFilesApproved: approved };
            }),
        );
    }

    public async setReasoning(
        workspace: OpenWorkspace,
        threadId: string,
        modelId: string,
        effort: unknown,
    ): Promise<void> {
        await this.#serializeSession(threadId, () =>
            this.#withWorkspaceMutation(workspace, async () => {
                const session = await this.#sessionForMutation(workspace, threadId);

                if (selectionValue(await session.thread.getSetting({ key: MODEL_SELECTION }))?.kind === 'router') {
                    throw new RouteError('The router controls reasoning effort.', 409);
                }

                if (session.model.get() !== modelId) {
                    throw new RouteError('The model changed before its reasoning effort was saved', 409);
                }

                if (effort !== null) {
                    validateEffort(
                        modelId,
                        effort,
                        this.#options.modelCapabilities?.current().get(modelId)?.reasoningEfforts,
                    );
                }

                await session.thread.setSetting({
                    key: REASONING_SETTING,
                    value: effort === null ? null : { modelId, effort },
                });
                runtimeEvents.emit({ type: 'sessions-changed', workspacePath: workspace.path });
            }),
        );
    }

    public async toggleDaybreak(
        workspace: OpenWorkspace,
        threadId: string,
    ): Promise<{ enabled: boolean; modelId: string }> {
        const thread = await workspace.built.controller.queryThreadById({ threadId });
        const session =
            thread?.resourceId === workspace.resourceId && (await WorkspaceManager.resume(workspace, threadId));

        if (!session) {
            throw new RouteError('Session not found', 404);
        }

        if (
            this.#hasActiveTurn(session, threadId) ||
            this.#conversationCommands.has(threadId) ||
            this.#sessionMutations.has(threadId)
        ) {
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

    public async conversationGoal(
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

            if (this.#conversationCommands.has(threadId) || this.#sessionMutations.has(threadId)) {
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
                        await this.#abortWithStatus(
                            session,
                            change.action === 'pause' ? 'paused' : 'cancelled',
                            change.action === 'pause'
                                ? 'The user paused the conversation goal.'
                                : 'The user cleared the conversation goal.',
                        );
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
                            maxRuns: nativeGoalMaxRuns(goalMaxRuns),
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
                            maxRuns: nativeGoalMaxRuns(goalMaxRuns, runsUsed),
                        });
                        prompt = GOAL_CONTINUATION_PROMPT;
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
            await this.sendMessage(workspace.path, threadId, prompt, undefined, { routeUserTurn: false });
        }

        if (!current) {
            return null;
        }

        const { objective, status, runsUsed, maxRuns = goalMaxRuns, pausedReason } = current;

        return {
            objective,
            status,
            runsUsed,
            maxRuns: goalMaxRunsFromNative(maxRuns),
            pausedReason,
            checkpoint: await workspace.built.progress.read(threadId, current),
        };
    }

    public async recordedSystemPrompt(workspace: OpenWorkspace, threadId: string): Promise<RecordedSystemMessage[]> {
        return this.#contextReader.recordedSystemPrompt(workspace, threadId);
    }

    public async contextWindow(workspace: OpenWorkspace, threadId: string): Promise<ContextWindowUsage> {
        return this.#contextReader.contextWindow(workspace, threadId);
    }

    public async sessionDiagnostics(workspace: OpenWorkspace, threadId: string, appVersion: string) {
        return this.#contextReader.sessionDiagnostics(workspace, threadId, appVersion);
    }

    public async contextSnapshot(workspace: OpenWorkspace, threadId: string): Promise<ContextWindowSnapshot> {
        return this.#contextReader.contextSnapshot(workspace, threadId);
    }

    public async summarizeConversation(workspace: OpenWorkspace, threadId: string, command: 'compact' | 'recap') {
        const thread = await workspace.built.controller.queryThreadById({ threadId });
        const session =
            thread?.resourceId === workspace.resourceId && (await WorkspaceManager.resume(workspace, threadId));

        if (!session) {
            throw new RouteError('Session not found', 404);
        }

        if (
            this.#hasActiveTurn(session, threadId) ||
            this.#conversationCommands.has(threadId) ||
            this.#sessionMutations.has(threadId)
        ) {
            throw new RouteError('Wait for the current action to finish.', 409);
        }

        this.#conversationCommands.add(threadId);

        try {
            return await this.#withWorkspaceMutation(workspace, async () => {
                const modelId = session.model.get();

                if (!modelId) {
                    throw new RouteError('Choose a model for this conversation first.', 409);
                }

                if (command === 'compact') {
                    try {
                        const compacted = await this.#options.memory.compact(
                            threadId,
                            workspace.resourceId,
                            modelId,
                            (event) => session.emit(event),
                        );

                        return { compacted };
                    } finally {
                        await workspace.built.controller.loadOMProgress(session);
                    }
                }

                return { summary: await this.#options.memory.recap(threadId, workspace.resourceId, modelId) };
            });
        } finally {
            this.#conversationCommands.delete(threadId);
        }
    }

    /** Sends a user message through the in-process session so the workspace is rescanned first. */
    public async runStatus(workspace: OpenWorkspace, threadId: string): Promise<RunStatusSnapshot> {
        const session = await WorkspaceManager.resume(workspace, threadId);

        if (!session) {
            throw new RouteError('Session not found', 404);
        }

        return this.#runStatus.read(session);
    }

    async #abortWithStatus(session: Session, kind: RunStopKind, reason: string, begin = false): Promise<void> {
        const writes: Promise<unknown>[] = [];

        if (begin) {
            writes.push(this.#runStatus.begin(session));
        }

        // Queue intent before abort emits terminal events, but never wait for storage to stop execution.
        writes.push(this.#runStatus.requestedStop(session, kind, reason));

        try {
            writes.push(session.abort());
        } finally {
            await Promise.all(writes);
        }
    }

    public async abortSession(workspace: OpenWorkspace, threadId: string): Promise<void> {
        const preparing = this.#routingAborts.has(threadId);
        this.abortRouting(threadId);
        const session = await WorkspaceManager.resume(workspace, threadId);

        if (!session) {
            throw new RouteError('Session not found', 404);
        }

        const begin =
            (preparing || session.suspensions.hasPending() || session.approval.isArmed()) && !session.run.isRunning();

        await this.#abortWithStatus(session, 'cancelled', 'The user cancelled the run.', begin);
    }

    /** Identifies native dispatches, including local sends, steering and queued turns. */
    public dispatchGeneration(session: Session): number {
        return this.#dispatchGenerations.get(session) ?? 0;
    }

    /** Unlike local stop, this must not cancel routing or a newer dispatch before ownership is checked. */
    public async abortSessionIf(
        workspace: OpenWorkspace,
        threadId: string,
        ownsSession: (session: Session) => boolean,
    ): Promise<boolean> {
        return this.#serializeSession(threadId, async () => {
            const session = await WorkspaceManager.resume(workspace, threadId);

            if (!session || !ownsSession(session)) {
                return false;
            }

            // No await between ownership validation and native abort inside #abortWithStatus.
            const begin = (session.suspensions.hasPending() || session.approval.isArmed()) && !session.run.isRunning();
            await this.#abortWithStatus(session, 'cancelled', 'The user cancelled the run.', begin);

            return true;
        });
    }

    public async continueSession(workspace: OpenWorkspace, threadId: string, stopId: string): Promise<void> {
        if (this.#continuations.has(threadId)) {
            throw new RouteError('Continuation is already starting.', 409);
        }

        this.#continuations.add(threadId);

        try {
            await this.sendMessage(workspace.path, threadId, CONTINUATION_PROMPT, async (session) => {
                if (this.#hasActiveTurn(session, threadId)) {
                    throw new RouteError(
                        'Resolve pending approvals or questions and wait for the current run to stop before continuing.',
                        409,
                    );
                }

                const status = await this.#runStatus.read(session);
                const stop = currentRunStop(status);

                if (stop?.id !== stopId) {
                    throw new RouteError(
                        'This stop is no longer current. Reload the conversation before continuing.',
                        409,
                    );
                }

                if (!stop.recoverable) {
                    throw new RouteError(
                        'This stop cannot be continued directly. Resolve its cause and send a new message.',
                        409,
                    );
                }

                const options = { threadId };
                const goal = await workspace.built.agent.getObjective(options);

                if (goal?.status === 'paused') {
                    await workspace.built.agent.updateObjectiveOptions({
                        ...options,
                        status: 'active',
                        maxRuns: nativeGoalMaxRuns(this.#options.settings.get().goalMaxRuns, goal.runsUsed),
                    });
                }
            });
        } finally {
            this.#continuations.delete(threadId);
        }
    }

    async #applyMergeryPolicy(
        workspace: OpenWorkspace,
        session: Session,
        { modeId, modelId, routerId, globalAgentOnly }: NonNullable<MessageDispatchOptions['mergeryPolicy']>,
    ): Promise<void> {
        const mode = requireMergeryMode(workspace, modeId, globalAgentOnly);

        if (session.mode.get() !== modeId) {
            await session.mode.switch({ modeId });
        }

        const previous = selectionValue(await session.thread.getSetting({ key: MODEL_SELECTION }));

        if (routerId) {
            const router = WorkspaceManager.#selectedRouter(workspace, routerId);

            if (previous?.kind !== 'router' || previous.routerId !== routerId) {
                await session.thread.deleteSetting({ key: ROUTER_DECISION });
                await session.thread.setSetting({ key: MODEL_SELECTION, value: { kind: 'router', routerId } });
            }

            await session.thread.setSetting({ key: REASONING_SETTING, value: null });
            await session.state.set({ thinkingLevel: undefined });
            await session.thread.setSetting({ key: ROUTER_SNAPSHOT, value: router });
        } else {
            const configuredModel =
                (modelId ? undefined : mode.defaultModelId) ?? this.#catalog.sessionModel(modelId || undefined);

            if (session.model.get() !== configuredModel) {
                await session.model.switch(configuredModel);
            }

            await session.thread.setSetting({ key: REASONING_SETTING, value: null });
            await session.state.set({ thinkingLevel: undefined });

            if (previous?.kind === 'router') {
                await session.thread.deleteSetting({ key: ROUTER_DECISION });
                await session.thread.deleteSetting({ key: ROUTER_SNAPSHOT });
            }

            if (modelId) {
                await session.thread.setSetting({ key: MODEL_SELECTION, value: { kind: 'model', modelId } });
            } else if (previous) {
                await session.thread.deleteSetting({ key: MODEL_SELECTION });
            }
        }

        const permissionRules = permissionRulesFor(this.#options.settings.get().permissionPreset);
        const previousTools = session.permissions.getRules().tools;

        // The connector's preset refresh must not discard explicit host-file restrictions
        // on a linked session. Do not carry per-tool allows into a refreshed policy.
        for (const toolName of EXTERNAL_FILE_TOOLS) {
            const policy = previousTools[toolName];

            if (policy === 'ask' || policy === 'deny') {
                permissionRules.tools[toolName] = policy;
            }
        }

        await session.state.set({ permissionRules });
    }

    public async sendMessage(
        workspacePath: string | undefined,
        threadId: string,
        input: string | HandoffDecision,
        beforeSend?: BeforeSend,
        options: MessageDispatchOptions = {},
    ): Promise<void> {
        await this.#dispatchMessage(workspacePath, threadId, input, beforeSend, options, 'message');
    }

    /** Automation fires only into an idle session, and waits for the native dispatch to settle outside the mutation lock. */
    public async runScheduledMessage(
        workspacePath: string | undefined,
        threadId: string,
        prompt: string,
    ): Promise<'started' | 'busy' | 'missing'> {
        const outcome = await this.#dispatchMessage(workspacePath, threadId, prompt, undefined, {}, 'automation');

        if (outcome.kind === 'started') {
            try {
                await outcome.settled;
            } catch (error) {
                if (isSessionStartupCancelledError(error)) {
                    return 'busy';
                }

                throw error;
            }

            return 'started';
        }

        if (outcome.kind === 'handled') {
            throw new Error('Scheduled dispatch did not start a turn');
        }

        return outcome.kind;
    }

    async #dispatchMessage(
        workspacePath: string | undefined,
        threadId: string,
        input: string | HandoffDecision,
        beforeSend: BeforeSend | undefined,
        options: MessageDispatchOptions,
        source: 'message' | 'automation',
    ): Promise<DispatchOutcome> {
        const scheduled = source === 'automation';
        const {
            steer = false,
            routeUserTurn = typeof beforeSend !== 'function',
            allowRouterSwitch = true,
            author,
            queue = false,
            queuedMessageId,
            interactive = false,
            disabledTools,
            images,
            mergeryPolicy,
        } = options;

        if (scheduled && (this.isRouting(threadId) || this.#conversationCommands.has(threadId))) {
            const workspace = workspacePath ? this.find(workspacePath) : this.quick();
            const thread = await workspace?.controllerSlot.current?.built.controller.queryThreadById({ threadId });

            return workspace && thread?.resourceId === workspace.resourceId ? { kind: 'busy' } : { kind: 'missing' };
        }

        if (this.#conversationCommands.has(threadId)) {
            if (scheduled) {
                return { kind: 'busy' };
            }

            throw new RouteError('Wait for the current conversation command to finish.', 409);
        }

        const abort = new AbortController();
        const pending = this.#routingAborts.get(threadId) ?? new Set<AbortController>();
        pending.add(abort);
        this.#routingAborts.set(threadId, pending);

        try {
            return await this.#serializeSession<DispatchOutcome>(threadId, async () => {
                abort.signal.throwIfAborted();

                if (this.#conversationCommands.has(threadId)) {
                    if (scheduled) {
                        return { kind: 'busy' };
                    }

                    throw new RouteError('Wait for the current conversation command to finish.', 409);
                }

                const workspace = workspacePath ? this.find(workspacePath) : this.quick();

                if (workspace && !builtIfReady(workspace)) {
                    if (scheduled) {
                        return { kind: 'busy' };
                    }

                    await this.refresh(workspace);
                }

                const thread = await workspace?.built.controller.queryThreadById({ threadId });

                if (!workspace || thread?.resourceId !== workspace.resourceId) {
                    if (scheduled) {
                        return { kind: 'missing' };
                    }

                    throw new RouteError('Session not found', 404);
                }

                if (scheduled) {
                    const active = await workspace.built.controller.getSession(threadId);

                    if (
                        active?.thread.getId() === threadId &&
                        active.identity.getResourceId() === workspace.resourceId &&
                        this.#hasActiveTurn(active, threadId)
                    ) {
                        return { kind: 'busy' };
                    }
                }

                await this.refresh(workspace);

                if (this.#open.get(workspace.controllerId) !== workspace || this.#shuttingDown) {
                    if (scheduled) {
                        return { kind: 'missing' };
                    }

                    throw new RouteError('The workspace closed before the message could run.', 409);
                }

                if (scheduled && workspace.stale) {
                    return { kind: 'busy' };
                }

                this.#requireCurrentController(workspace, threadId);

                return this.#withWorkspaceMutation<DispatchOutcome>(workspace, async () => {
                    const session = await WorkspaceManager.resume(workspace, threadId);

                    if (!session) {
                        if (scheduled) {
                            return { kind: 'missing' };
                        }

                        throw new RouteError('Session not found', 404);
                    }

                    if (scheduled) {
                        // Parked SDK state can be absent from a newly reconstructed live session after restart.
                        // Do not supersede a durable suspended journal entry with a new scheduled turn.
                        if (
                            this.#hasActiveTurn(session, threadId) ||
                            (await this.#runStatus.read(session)).current?.state === 'suspended'
                        ) {
                            return { kind: 'busy' };
                        }
                    }

                    if (mergeryPolicy) {
                        if (this.#hasActiveTurn(session, threadId)) {
                            throw new RouteError(
                                'Finish the current turn in this Mergery session before starting a follow-up.',
                                409,
                            );
                        }

                        await this.#applyMergeryPolicy(workspace, session, mergeryPolicy);
                    }

                    const requestContext =
                        interactive || disabledTools?.length ? new RequestContext<unknown>() : undefined;

                    if (interactive) {
                        requestContext?.set(INTERACTIVE_HANDOFFS, true);
                    }

                    if (disabledTools?.length) {
                        requestContext?.set(DISABLED_REQUEST_TOOLS, [...new Set(disabledTools)]);
                    }

                    let content: string;
                    let handoffChoice: HandoffOffer['choices'][number] | undefined;
                    let handoffSourceMode: string | undefined;

                    if (typeof input === 'string') {
                        content = input;
                    } else {
                        const { current } = await this.#runStatus.read(session);

                        if (
                            current?.state !== 'complete' ||
                            current.id !== input.runId ||
                            current.modeId !== session.mode.get() ||
                            !current.handoff
                        ) {
                            throw new RouteError('This handoff is no longer available.', 409);
                        }

                        if (input.choice === null) {
                            await this.#runStatus.dismissHandoff(session, input.runId);

                            return { kind: 'handled' };
                        }

                        if (this.#hasActiveTurn(session, threadId)) {
                            throw new RouteError('Wait for the current action to finish.', 409);
                        }

                        const choice = current.handoff.choices.at(input.choice);

                        if (!choice) {
                            throw new RouteError('This handoff choice is no longer available.', 409);
                        }

                        const target = workspace.built.modes.find(({ id }) => id === choice.modeId);

                        if (!target || (target.id !== 'build' && target.metadata?.kind !== 'custom-agent')) {
                            throw new RouteError('This handoff agent is no longer available.', 409);
                        }

                        if (
                            choice.modelId &&
                            !(await this.models({ timeoutMs: CATALOG_WAIT_MS })).some(
                                ({ id, hasApiKey }) => id === choice.modelId && hasApiKey,
                            )
                        ) {
                            throw new RouteError('This handoff model is no longer available.', 409);
                        }

                        handoffChoice = choice;
                        handoffSourceMode = current.modeId;
                        content = choice.prompt;
                    }

                    if (steer && queuedMessageId) {
                        if (session.mode.get() === 'agent-router') {
                            throw new RouteError(
                                'Send a new message to use Agent Router, or choose an agent directly.',
                                409,
                            );
                        }

                        await this.#steerQueuedMessage(
                            workspace,
                            session,
                            threadId,
                            queuedMessageId,
                            content,
                            abort.signal,
                            requestContext,
                        );

                        return { kind: 'handled' };
                    }

                    const routedMode = await this.#classifyAgentMode(
                        workspace,
                        session,
                        threadId,
                        content,
                        abort.signal,
                    );
                    let decision: ModelRouterDecision | undefined;

                    const resolvesRoute = routeUserTurn && !handoffChoice;

                    if (resolvesRoute) {
                        decision = await this.#resolveRouterForTurn(
                            workspace,
                            session,
                            threadId,
                            content,
                            abort.signal,
                            allowRouterSwitch && !scheduled && !queue && !steer,
                            Boolean(images?.length),
                        );
                    } else if (!handoffChoice?.modelId) {
                        decision = routerDecision(await session.thread.getSetting({ key: ROUTER_DECISION }));
                    }

                    abort.signal.throwIfAborted();
                    const messageModel = handoffChoice?.modelId ?? decision?.modelId ?? session.model.get();

                    // Routed decisions have already passed this check before any route mutation.
                    if (!resolvesRoute || !decision) {
                        this.#validateMessageImages(messageModel, Boolean(images?.length));
                    }

                    if (routedMode !== undefined) {
                        if (session.mode.get() !== 'agent-router' || this.#hasActiveTurn(session, threadId)) {
                            throw new RouteError('The session changed while Agent Router was selecting an agent.', 409);
                        }

                        await session.mode.switch({ modeId: routedMode });
                    }

                    // Name the session after its first message right away; Mastra refines the title once it completes.
                    if ((await session.thread.getSetting({ key: 'htpSnippet' })) !== true) {
                        if ((await session.thread.getSetting({ key: TITLE_PINNED_THREAD_METADATA_KEY })) !== true) {
                            await session.thread.rename({
                                title:
                                    trimToSnippet(
                                        mergeryPolicy ? (mergeryTitleText(content) ?? MERGERY_TITLE_FALLBACK) : content,
                                        TITLE_SNIPPET_LENGTH,
                                    ) || 'New session',
                                pin: false,
                            });
                        }

                        await session.thread.setSetting({ key: 'htpSnippet', value: true });
                    }

                    if (typeof beforeSend === 'function') {
                        await beforeSend(session);
                    }

                    await announcePrompt(workspace, session, content);
                    abort.signal.throwIfAborted();

                    if (handoffChoice) {
                        if (session.mode.get() !== handoffSourceMode) {
                            throw new RouteError('The active agent changed before the handoff.', 409);
                        }

                        if (this.#hasActiveTurn(session, threadId)) {
                            throw new RouteError('Wait for the current action to finish.', 409);
                        }

                        if (handoffChoice.modelId) {
                            const modelId = handoffChoice.modelId;
                            const changed = session.model.get() !== modelId;
                            const previous = selectionValue(await session.thread.getSetting({ key: MODEL_SELECTION }));

                            if (changed) {
                                await session.model.switch(modelId);
                            }

                            if (changed || previous?.kind === 'router') {
                                await session.thread.setSetting({ key: REASONING_SETTING, value: null });
                            }

                            await session.thread.deleteSetting({ key: ROUTER_DECISION });
                            await session.thread.deleteSetting({ key: ROUTER_SNAPSHOT });
                            await session.thread.setSetting({
                                key: MODEL_SELECTION,
                                value: { kind: 'model', modelId },
                            });
                        }

                        await session.mode.switch({ modeId: handoffChoice.modeId });
                    }

                    if (steer && session.run.isRunning()) {
                        await this.#runStatus.requestedStop(
                            session,
                            'cancelled',
                            'The previous run was stopped to apply a steering message.',
                        );
                    }

                    const reservedRun = !(queue && queuedMessageId) && (await this.#runStatus.begin(session));
                    const generation = this.dispatchGeneration(session) + 1;

                    try {
                        abort.signal.throwIfAborted();

                        if (beforeSend && typeof beforeSend !== 'function') {
                            beforeSend.beforeDispatch(session, generation);
                        }
                    } catch (error) {
                        // Only this dispatch's speculative reservation needs a synthetic terminal event.
                        // Queued turns and no-op begins do not own the existing lifecycle.
                        if (reservedRun && !session.run.isRunning()) {
                            await this.#runStatus.requestedStop(
                                session,
                                abort.signal.aborted ? 'cancelled' : 'failed',
                                abort.signal.aborted
                                    ? 'Message dispatch was cancelled before execution.'
                                    : 'Message dispatch was rejected before execution.',
                            );
                        }

                        throw error;
                    }

                    this.#dispatchGenerations.set(session, generation);
                    // Keep selection stable from handoff through run/queue setup, before Mastra reports a live run.
                    const count = (this.#dispatchedTurns.get(threadId)?.count ?? 0) + 1;
                    this.#dispatchedTurns.set(threadId, { count, workspace });
                    let turn;

                    if (steer) {
                        turn = steerSession(session, () => session.steer({ content, requestContext, files: images }));
                    } else if (queue && queuedMessageId) {
                        turn = this.#queueMessage(
                            workspace,
                            session,
                            threadId,
                            queuedMessageId,
                            content,
                            abort.signal,
                            requestContext,
                            images,
                        );
                    } else {
                        const nativeSend = () =>
                            queue
                                ? session.followUp({ content, requestContext, files: images })
                                : session.sendMessage({
                                      content,
                                      requestContext,
                                      files: images,
                                      ...(author ? { author } : {}),
                                      ...(decision
                                          ? { tracingOptions: { metadata: { routerDecision: decision } } }
                                          : {}),
                                  });

                        turn = scheduled ? nativeSend() : guardSessionStartup(session, nativeSend);
                    }

                    // The turn runs on the session event stream, without delaying the HTTP acknowledgement.
                    const dispatched = turn.finally(() => {
                        const remaining = (this.#dispatchedTurns.get(threadId)?.count ?? 1) - 1;

                        if (remaining) {
                            this.#dispatchedTurns.set(threadId, { count: remaining, workspace });
                        } else {
                            this.#dispatchedTurns.delete(threadId);
                        }
                    });

                    if (queue && queuedMessageId) {
                        await dispatched;
                    } else {
                        void dispatched.catch((error: unknown) => {
                            if (scheduled && isSessionStartupCancelledError(error)) {
                                return;
                            }

                            session.emit({
                                type: 'error',
                                error: error instanceof Error ? error : new Error(String(error)),
                            });
                        });
                    }

                    return { kind: 'started', settled: dispatched };
                });
            });
        } catch (error) {
            if (abort.signal.aborted) {
                if (scheduled) {
                    const workspace = workspacePath ? this.find(workspacePath) : this.quick();

                    return workspace && !this.#shuttingDown ? { kind: 'busy' } : { kind: 'missing' };
                }

                throw new RouteError('Model routing or message dispatch was cancelled.', 409);
            }

            throw error;
        } finally {
            pending.delete(abort);

            if (!pending.size) {
                this.#routingAborts.delete(threadId);
            }
        }
    }

    #forgetQueuedMessage(workspace: OpenWorkspace, threadId: string, id: string): void {
        const threads = this.#queuedMessages.get(workspace);
        const queue = threads?.get(threadId);

        if (queue?.delete(id) && !queue.size) {
            threads?.delete(threadId);
        }
    }

    async #queueMessage(
        workspace: OpenWorkspace,
        session: Session,
        threadId: string,
        id: string,
        content: string,
        abortSignal: AbortSignal,
        requestContext?: RequestContext,
        images?: ChatImage[],
    ): Promise<void> {
        const { machinery } = session;
        await machinery.authorizeExecute?.();
        const resourceId = session.identity.getResourceId();
        const agent = machinery.getAgent();
        // Session.followUp generates its own ID. Use the same native queue with the renderer's ID
        // so actions and transcript events can identify the exact message even when the text repeats.
        session.ensureFollowUpBinding(agent, resourceId, threadId);
        const streamOptions = await machinery.buildStreamOptions({ abortSignal, requestContext });
        abortSignal.throwIfAborted();
        const threads = this.#queuedMessages.get(workspace) ?? new Map<string, Map<string, PendingQueuedMessage>>();
        const queue = threads.get(threadId) ?? new Map<string, PendingQueuedMessage>();

        if (queue.has(id)) {
            throw new RouteError('This message is already queued.', 409);
        }

        queue.set(id, { id, text: content, disabledTools: disabledRequestTools(requestContext), images });
        threads.set(threadId, queue);
        this.#queuedMessages.set(workspace, threads);

        try {
            const accepted = await agent.queueSignal(
                { id, type: 'user', tagName: 'user', contents: messageWithImages(content, images) },
                { resourceId, threadId, ifIdle: { streamOptions } },
            ).accepted;

            if (accepted.action !== 'deliver' && accepted.action !== 'wake') {
                throw new RouteError('The session could not accept the queued message.', 409);
            }
        } catch (error) {
            this.#forgetQueuedMessage(workspace, threadId, id);

            throw error;
        }
    }

    async #claimQueuedMessage(workspace: OpenWorkspace, session: Session, threadId: string, id: string): Promise<void> {
        const { cancelledSignalIds } = await session.machinery.getAgent().cancelQueuedMessages({
            resourceId: session.identity.getResourceId(),
            threadId,
            signalIds: [id],
        });

        if (!cancelledSignalIds.includes(id)) {
            this.#forgetQueuedMessage(workspace, threadId, id);

            throw new RouteError('This message is no longer queued.', 410);
        }
    }

    async #steerQueuedMessage(
        workspace: OpenWorkspace,
        session: Session,
        threadId: string,
        id: string,
        content: string,
        signal: AbortSignal,
        requestContext?: RequestContext,
    ): Promise<void> {
        const queue = this.#queuedMessages.get(workspace)?.get(threadId);
        const message = queue?.get(id);

        if (!message) {
            throw new RouteError('This message is no longer queued.', 410);
        }

        if (message.text !== content) {
            throw new RouteError('The steering text does not match the queued message.', 409);
        }

        if (message.disabledTools?.length) {
            requestContext ??= new RequestContext<unknown>();
            requestContext.set(DISABLED_REQUEST_TOOLS, message.disabledTools);
        }

        const interruptedRun = session.stream.activeRunId() ?? session.run.getRunId();
        signal.throwIfAborted();

        if (!message.retry) {
            await this.#claimQueuedMessage(workspace, session, threadId, id);
        }

        // Once claimed, keep the original text available until a replacement is accepted.
        message.retry = true;

        try {
            signal.throwIfAborted();
            const activeRun = session.stream.activeRunId() ?? session.run.getRunId();
            const deliver = async (decision?: ModelRouterDecision): Promise<void> => {
                signal.throwIfAborted();
                const { action } = await session.sendSignal(
                    { content: messageWithImages(message.text, message.images) },
                    {
                        requireDelivery: true,
                        ifActive: { behavior: 'discard' },
                        requestContext,
                        ...(decision ? { tracingOptions: { metadata: { routerDecision: decision } } } : {}),
                    },
                ).accepted;

                if (action !== 'wake' && action !== 'deliver') {
                    throw new Error('The runtime did not accept the steering message.');
                }
            };

            if (activeRun || session.run.isRunning()) {
                if (!interruptedRun || activeRun !== interruptedRun) {
                    throw new Error('Another run started while claiming the queued message.');
                }

                await steerSession(
                    session,
                    async () => {
                        await session.abort();
                        await deliver();
                    },
                    (error) =>
                        session.emit({
                            type: 'error',
                            error: error instanceof Error ? error : new Error(String(error)),
                        }),
                );
            } else {
                const decision = await this.#resolveRouterForTurn(
                    workspace,
                    session,
                    threadId,
                    message.text,
                    signal,
                    false,
                    Boolean(message.images?.length),
                );

                await deliver(decision);
            }
        } catch (error) {
            this.#options.log.warn('Could not deliver queued steering message', { error: String(error) });

            throw new RouteError('Steering failed before delivery. The message is available to retry.', 409);
        }

        this.#forgetQueuedMessage(workspace, threadId, id);
    }

    public async queuedMessages(workspace: OpenWorkspace, threadId: string): Promise<QueuedMessage[]> {
        return this.#serializeSession(threadId, async () => {
            const thread = await workspace.built.controller.queryThreadById({ threadId });

            if (thread?.resourceId !== workspace.resourceId) {
                throw new RouteError('Session not found', 404);
            }

            return [...(this.#queuedMessages.get(workspace)?.get(threadId)?.values() ?? [])].map(
                ({ disabledTools: _disabledTools, images: _images, ...message }) => message,
            );
        });
    }

    public async cancelQueuedMessage(workspacePath: string | undefined, threadId: string, id: string): Promise<void> {
        await this.#serializeSession(threadId, async () => {
            const workspace = workspacePath ? this.find(workspacePath) : this.quick();
            const session = workspace && (await WorkspaceManager.resume(workspace, threadId));

            if (!session) {
                throw new RouteError('Session not found', 404);
            }

            if (!this.#queuedMessages.get(workspace)?.get(threadId)?.get(id)?.retry) {
                await this.#claimQueuedMessage(workspace, session, threadId, id);
            }

            this.#forgetQueuedMessage(workspace, threadId, id);
        });
    }

    public async markDone(workspacePath: string | undefined, threadId: string, done: boolean): Promise<void> {
        this.abortRouting(threadId);
        await this.#serializeSession(threadId, async () => {
            const workspace = workspacePath ? this.find(workspacePath) : this.quick();
            const session = workspace && (await WorkspaceManager.resume(workspace, threadId));

            if (!session) {
                return;
            }

            await session.thread.setSetting({ key: 'htpDone', value: done });
            await workspace.built.controller.deleteSession({ sessionId: threadId });
            await workspace.built.releaseChatSandbox?.(threadId);
            this.#scheduleSessionNotification(workspacePath);
        });
    }

    public async deleteSession(workspacePath: string | undefined, threadId: string): Promise<void> {
        this.abortRouting(threadId);
        await this.#serializeSession(threadId, async () => {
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

            await session.abort();
            await session.abortSettled({ untilIdle: true });
            await this.#options.mastra.observability.flush();
            // Like `/clear` in Copilot CLI: the hooks run in the background and the session is not held for them.
            void workspace.hooks.sessionEnded(threadId, 'user_exit');
            await this.#historyWrites.get(threadId);
            await session.thread.delete({ threadId });
            this.#queuedMessages.get(workspace)?.delete(threadId);
            const storage = this.#options.storage;

            if (storage instanceof RuntimeStorage) {
                void storage.flushDeletedTelemetry().catch((error: unknown) => {
                    this.#options.log.warn('Could not delete conversation telemetry', { error: String(error) });
                });
            }

            await unlink(join(this.#options.dataDir, 'transcripts', `${threadId}.jsonl`)).catch(() => undefined);
            await workspace.built.controller.deleteSession({ sessionId: threadId });
            await workspace.built.releaseChatSandbox?.(threadId);
            this.#scheduleSessionNotification(workspacePath);
        });
    }

    /** Files a session changed through edit tools, read from its stored tool calls. */
    public async sessionEdits(workspacePath: string | undefined, threadId: string): Promise<GitFileInfo[]> {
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
    public resolveWorkspaceFile(workspacePath: string, relativePath: string): string | undefined {
        const workspace = this.find(workspacePath);

        if (!workspace?.path) {
            return undefined;
        }

        const absolute = join(workspace.path, relativePath);

        return displayRelative(workspace.path, absolute).startsWith('..') ? undefined : absolute;
    }
}
