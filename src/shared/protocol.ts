/**
 * Wire contracts shared by the Mastra runtime (`src/runtime`), the Electron shell (`src/electron`)
 * and the renderer (`src/renderer`). Everything here is plain data so it survives JSON and IPC.
 */

import type { ExecutionSettings } from './execution-limits.js';
import type { GoalCheckpoint } from './goal-progress.js';
import type {
    ModelRouterDecision,
    ModelRouterDefinition,
    ModelRouterDiagnostic,
    ModelSelection,
} from './model-router.js';

/** Handed from the Electron shell to the renderer before it talks to the runtime. */
export interface BootstrapInfo {
    serverUrl: string;
    token: string;
    appVersion: string;
    platform: string;
    dataDir: string;
    /** Renderer origin the runtime allows for CORS (the `app://` origin or the Vite dev server). */
    rendererUrl: string;
}

export interface ModelProviderInfo {
    /** Provider key as used in model ids, e.g. `zhipuai` or `llmgateway`. */
    id: string;
    name: string;
    apiKeyEnvVar?: string;
    /** Whether the provider's credential is present, or the provider needs none. */
    configured: boolean;
}

export interface RuntimeInfo {
    name: string;
    version: string;
    pid: number;
    dataDir: string;
    homeDir: string;
    copilotHome: string;
    /** Operating-system account name, for the greeting. */
    userName: string;
    providers: ModelProviderInfo[];
    ollama: { url: string; reachable: boolean };
    workspaces: WorkspaceInfo[];
    recentWorkspaces: string[];
}

export type CustomizationScope = 'user' | 'workspace';

/** Every hook event Copilot defines, by its runtime name. The PascalCase spellings are aliases of these. */
export type HookEvent =
    | 'sessionStart'
    | 'sessionEnd'
    | 'userPromptSubmitted'
    | 'userPromptTransformed'
    | 'preToolUse'
    | 'postToolUse'
    | 'postToolUseFailure'
    | 'permissionRequest'
    | 'agentStop'
    | 'subagentStart'
    | 'subagentStop'
    | 'preCompact'
    | 'notification'
    | 'errorOccurred';

/**
 * Where a hook comes from. Policy hooks are the machine administrator's and always run; user hooks are the user's
 * own; workspace hooks come from the open folder and wait for trust; agent hooks belong to one custom agent.
 */
export type HookSource = 'policy' | 'user' | 'workspace' | 'agent';

export type HookKind = 'command' | 'http' | 'prompt';

/** One hook as the Customizations view lists it. */
export interface CustomizationToggle {
    toggleId?: string;
    disabledByUser?: boolean;
}

export interface HookInfo extends CustomizationToggle {
    event: HookEvent;
    kind: HookKind;
    source: HookSource;
    /** Configuration file, or the agent file for an agent's own hook. */
    sourceFile: string;
    /** What runs: the command, the executable with its arguments, the URL, or the prompt. */
    summary: string;
    matcher?: string;
    /** The custom agent whose front matter declares the hook, which runs only while that agent is selected. */
    agent?: { id: string; name: string };
    /** False while the workspace is not trusted, or when the hook is disabled. */
    enabled: boolean;
    /** Why a hook does not run: it waits for trust, a setting disables it, or its definition is invalid. */
    error?: string;
}

/** A hook file or block that was skipped, or an entry that was dropped, with the reason. */
export interface HookIssue {
    file: string;
    /** Event of the dropped entry; absent when a whole file or block was rejected. */
    event?: string;
    reason: string;
}

export type InstructionKind = 'agents-md' | 'copilot-instructions' | 'instructions' | 'claude-md' | 'claude-rule';

export interface InstructionFileInfo extends CustomizationToggle {
    /** Absolute path of the file. */
    path: string;
    /** Path relative to the scope root, for display. */
    relativePath: string;
    scope: CustomizationScope;
    kind: InstructionKind;
    name: string;
    description?: string;
    /** `applyTo` globs for `*.instructions.md` / `paths` for Claude rules. */
    applyTo?: string[];
    /** How the harness activates the file. */
    activation: 'always' | 'nested' | 'matching' | 'manual';
    /** Where the file sits in the instruction stack; lower loads first. */
    precedence: number;
    error?: string;
}

export interface SkillInfo extends CustomizationToggle {
    name: string;
    description: string;
    path: string;
    relativePath: string;
    scope: CustomizationScope;
    /** True for skills the harness reads from Copilot/Claude/Codex user or workspace folders. */
    userInvocable: boolean;
    disableModelInvocation: boolean;
    argumentHint?: string;
    /** True when a workspace skill has the same name and is the one the agent resolves. */
    shadowed?: boolean;
    error?: string;
}

export interface AgentHandoff {
    label: string;
    agent: string;
    prompt: string;
    send: boolean;
    model?: string;
}

export interface AgentInfo extends CustomizationToggle {
    /** Stable id used for the controller mode and subagent type. */
    id: string;
    name: string;
    description: string;
    path: string;
    relativePath: string;
    scope: CustomizationScope;
    /**
     * Tool references as the resolver names them: Copilot's aliases (`read`, `search`, `edit`, `execute`, `agent`) or
     * a name as written, e.g. `github/*`.
     */
    tools?: string[];
    /** The tools `tools` allows that `disallowed-tools` takes away, named the same way. */
    disallowedTools?: string[];
    /**
     * The other agents this one may start, as `Agent(type)` names them, by name or by id. `undefined` when it may
     * start any.
     */
    allowedSubagents?: string[];
    /** True when the agent tool is among the tools this one has, so that it can start another agent. */
    canDelegate: boolean;
    model?: string[];
    reasoningEffort?: string;
    skills?: string[];
    handoffs?: AgentHandoff[];
    handoffWarnings?: string[];
    argumentHint?: string;
    userInvocable: boolean;
    disableModelInvocation: boolean;
    /** Events of the `hooks` block in the agent's front matter, which run only while this agent is selected. */
    hooks?: HookEvent[];
    error?: string;
}

export type McpTransport = 'stdio' | 'http' | 'sse';

export type McpServerStatus = 'stopped' | 'connecting' | 'connected' | 'needs-auth' | 'authenticating' | 'error';

export interface McpSkillInfo {
    uri: string;
    name: string;
    description: string;
    verifiable: boolean;
}

export interface McpServerInfo extends CustomizationToggle {
    name: string;
    scope: CustomizationScope;
    /** Absolute path of the configuration file that defines the server. */
    sourceFile: string;
    transport: McpTransport;
    enabled: boolean;
    command?: string;
    args?: string[];
    url?: string;
    status: McpServerStatus;
    error?: string;
    tools: string[];
    skills?: McpSkillInfo[];
}

export interface LspServerInfo extends CustomizationToggle {
    name: string;
    scope: CustomizationScope | 'builtin';
    sourceFile?: string;
    command?: string;
    args?: string[];
    /** Extension → language id, as declared in the configuration. */
    fileExtensions: Record<string, string>;
    enabled: boolean;
    status: 'idle' | 'starting' | 'ready' | 'error' | 'unavailable';
    error?: string;
}

export interface Customizations {
    workspacePath: string;
    instructions: InstructionFileInfo[];
    skills: SkillInfo[];
    agents: AgentInfo[];
    personalities: import('./system-prompt.js').PersonalityInfo[];
    modelRouters: ModelRouterDefinition[];
    modelRouterIssues: ModelRouterDiagnostic[];
    mcpServers: McpServerInfo[];
    lspServers: LspServerInfo[];
    hooks: HookInfo[];
    hookIssues: HookIssue[];
    /** What each mode and custom agent is given, as a run of it would be, or why that could not be listed. */
    toolListing: ToolListing;
}

/** Where a tool comes from. `workspace` tools read and change the folder and run commands; `skill` tools load skills. */
export type ToolSource = 'workspace' | 'skill' | 'controller' | 'mcp';

/** One tool as the Customizations view lists it. */
export interface ToolInfo {
    name: string;
    description: string;
    source: ToolSource;
    /** How permissions treat it: reading, editing, running a command, an MCP tool, or none of these. */
    category: 'read' | 'edit' | 'execute' | 'mcp' | 'other';
    /** True when the tool has an approval rule of its own, beyond what its category decides. */
    needsApproval: boolean;
}

/** The tools of the modes, or why they could not be listed. */
export type ToolListing = { ok: true; modes: ToolModeInfo[] } | { ok: false; reason: 'failed'; detail?: string };

/** The tools of one mode or custom agent. */
export interface ToolModeInfo {
    modeId: string;
    modeName: string;
    /** This mode selects an execution mode before any tools are used. */
    routingOnly?: boolean;
    listingFailed?: boolean;
    /** True for the mode new sessions start in. */
    isDefault: boolean;
    /** The tools a run in this mode is given. */
    tools: ToolInfo[];
    /** Tools other modes have that this one leaves out, with the reason where there is one. */
    excluded: ToolInfo[];
}

export interface WorkspaceInfo {
    path: string;
    name: string;
    /** Key the workspace's AgentController is registered under. */
    controllerId: string;
    isGitRepo: boolean;
    branch?: string;
    resourcePrefix: string;
    /** False until the user trusts the folder. Nothing it defines runs or applies before that. */
    trusted: boolean;
    /** What the folder defines that waits for trust: MCP servers, language servers, hooks, a `.env` file. Empty once trusted. */
    trustReasons: string[];
}

export type SessionStatus = 'idle' | 'running' | 'needs-input' | 'error';

/** Provider effort values are specific to the selected model. */
export interface ReasoningSelection {
    modelId: string;
    effort: string;
}

export interface ConversationGoal {
    objective: string;
    status: 'active' | 'paused' | 'done';
    runsUsed: number;
    /** Cumulative evaluation ceiling; 0 means the evaluation limit is disabled. */
    maxRuns: number;
    pausedReason?: string;
    waitingForUser?: boolean;
    checkpoint?: GoalCheckpoint;
}

export type GoalAction = { action: 'set' | 'edit'; objective: string } | { action: 'pause' | 'resume' | 'clear' };

export interface SessionSummary {
    /** Thread id; sessions use one thread each, so it doubles as the session id. */
    id: string;
    workspacePath?: string;
    title: string;
    status: SessionStatus;
    modeId?: string;
    modelId?: string;
    selection?: ModelSelection;
    routingDecision?: ModelRouterDecision;
    reasoning?: ReasoningSelection;
    /** Null selects host execution. Omitted inherits the workspace's sandbox. */
    sandboxProfileId?: string | null;
    daybreakModelId?: string;
    /** Persisted explicit permission for this conversation's host external file tools. */
    externalHostFilesApproved?: boolean;
    createdAt: string;
    updatedAt: string;
    done: boolean;
}

export interface CreateSessionRequest {
    workspacePath?: string;
    modeId?: string;
    modelId?: string;
    selection?: ModelSelection;
    reasoning?: ReasoningSelection;
    permissions?: PermissionPreset;
    /** An explicit new-session Allow All choice, not a legacy preset. */
    externalHostFilesApproved?: boolean;
    sandboxProfileId?: string | null;
}

export type PermissionPreset = 'manual' | 'allow-all';

export interface FileEntryInfo {
    /** Path relative to the workspace root, using `/` separators. */
    path: string;
    name: string;
    type: 'file' | 'directory';
    /** Present for links in a no-follow directory listing. */
    symlink?: boolean;
    size?: number;
}

export interface FileContent {
    path: string;
    /** UTF-8 text, or base64 for binary files. */
    content: string;
    encoding: 'utf8' | 'base64';
    truncated: boolean;
    size: number;
}

export type GitFileStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked' | 'conflicted';

export interface GitFileInfo {
    path: string;
    previousPath?: string;
    status: GitFileStatus;
    staged: boolean;
    additions: number;
    deletions: number;
}

export interface GitDiff {
    /** Content on the base commit; empty for new files. */
    original: string;
    /** Current content; empty for deleted files. */
    modified: string;
    /** Unified diff from `git`. */
    diff: string;
    error?: string;
}

export interface GitStatus {
    isRepo: boolean;
    branch?: string;
    files: GitFileInfo[];
    error?: string;
}

export type LspQueryKind = 'diagnostics' | 'hover' | 'definition' | 'implementation';

export interface LspQuery {
    kind: LspQueryKind;
    /** Absolute workspace folder; omit for quick chats, which have no language servers. */
    workspacePath?: string;
    /** Workspace-relative file path. */
    path: string;
    /** Current editor buffer content, so servers see unsaved changes. */
    content: string;
    /** 1-based position for hover, definition and implementation queries. */
    line?: number;
    character?: number;
}

export interface LspDiagnosticView {
    severity: string;
    message: string;
    line: number;
    character: number;
    endLine?: number;
    endCharacter?: number;
    source?: string;
}

export interface LspLocationView {
    /** Absolute path of the target file. */
    path: string;
    line: number;
    character: number;
}

export type LspQueryResult =
    | { kind: 'diagnostics'; diagnostics: LspDiagnosticView[] }
    | { kind: 'hover'; hover: string | null }
    | { kind: 'definition' | 'implementation'; locations: LspLocationView[] }
    | { kind: 'error'; message: string };

/** One row of the model picker. */
export interface ModelInfo {
    id: string;
    provider: string;
    modelName: string;
    displayName?: string;
    reasoningEfforts?: string[];
    inputModalities?: import('./model-capabilities.js').ModelCapabilities['inputModalities'];
    releaseDate?: string;
    hasApiKey: boolean;
    apiKeyEnvVar?: string;
    apiKeyProviderName?: string;
    useCount: number;
}

export type ModeKind = 'builtin' | 'custom-agent';

export interface ModeInfo {
    id: string;
    name: string;
    description: string;
    isDefault: boolean;
    kind: ModeKind;
    /** Path of the custom agent file this mode comes from. */
    path?: string;
    argumentHint?: string;
    /** Model a custom agent names in its file, when it is available. Sessions started without a model use it. */
    modelId?: string;
    handoffs?: (Omit<AgentHandoff, 'agent'> & { modeId: string })[];
}

/** Sent on the `/htp/events` SSE stream so panels refresh when the workspace changes underneath them. */
export type RuntimeEvent =
    | { type: 'workspaces-changed' }
    | { type: 'models-changed' }
    | { type: 'sessions-changed'; workspacePath?: string }
    | { type: 'customizations-changed'; workspacePath: string }
    | { type: 'git-changed'; workspacePath: string }
    | { type: 'mcp-status'; workspacePath: string; servers: McpServerInfo[] }
    | { type: 'mcp-auth'; workspacePath: string; server: string; url: string }
    | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string };

/** A recurring prompt, backed by a Mastra schedule that posts into a dedicated session. */
export interface ScheduleInfo {
    id: string;
    name: string;
    prompt: string;
    cron?: string;
    status: 'active' | 'paused' | 'completed';
    workspacePath?: string;
    /** Session that receives each run, shown in the sidebar like any other. */
    threadId?: string;
    createdAt?: string;
    updatedAt?: string;
    lastRunAt?: string;
    nextRunAt?: string;
}

export interface CreateScheduleRequest {
    name: string;
    prompt: string;
    /** Cron expression, or empty for a one-off run at `runAt`. */
    cron?: string;
    runAt?: string;
    workspacePath?: string;
    modeId?: string;
    modelId?: string;
    permissions?: PermissionPreset;
}

export interface ExternalFolderGrant {
    workspacePath: string;
    path: string;
    access: 'read' | 'write';
}

export const DEFAULT_GIT_CO_AUTHOR = 'Sahaayaka <172057367+sahaayaka[bot]@users.noreply.github.com>';
export const DEFAULT_TRACE_RETENTION_DAYS = 7;
export const MAX_TRACE_RETENTION_DAYS = 3650;

export interface RecordedSystemMessage {
    role: 'system';
    content: string;
    createdAt: string;
}

/** A display-only acknowledgement. The SDK still publishes the canonical result after the batch. */
export const TOOL_EXECUTION_FINISHED = 'htp:tool-execution-finished';

export interface QueuedMessage {
    id: string;
    text: string;
    /** The native item was claimed but steering did not reach delivery. */
    retry?: boolean;
}

export interface AppSettings extends ExecutionSettings {
    dockerSandboxes?: import('./docker-sandboxes.js').DockerSandboxSettings;
    terminalIgnoreBracketedPasteMode?: boolean;
    terminalDefaultShell?: string;
    terminalInheritEnvironment?: boolean;
    terminalCopyOnSelection?: boolean;
    recentWorkspaces: string[];
    /** Workspaces whose own `.mcp.json` / `.vscode/mcp.json` servers may start without asking again. */
    trustedWorkspaces: string[];
    disabledCustomizations?: string[];
    externalFolderGrants?: ExternalFolderGrant[];
    allowTemporaryDirectoryAccess?: boolean;
    /** Runtime status returned by the settings API. */
    temporaryDirectoryAvailable?: boolean;
    /** Canonical host path shown before approval. Omitted when unavailable. */
    temporaryDirectoryPath?: string;
    defaultModelId?: string;
    /** Model for automatic conversation titles. Null uses the conversation model. */
    titleModelId?: string | null;
    /** Verified provider-qualified choice decision model; absent disables classification. */
    classifierModelId?: string | null;
    /** Decision model used when a session selects Agent Router. */
    agentRouterClassifierModelId?: string | null;
    permissionPreset: PermissionPreset;
    /** Explicitly selected default for future sessions only; absent in old settings. */
    allowExternalHostFilesByDefault?: boolean;
    /** Name and email for the Co-Authored-By trailer. Empty disables the prompt instruction. */
    gitCoAuthor: string;
    /** Text that replaces the built-in base prompt. Null uses the built-in prompt. */
    systemPrompt: string | null;
    disabledSystemPromptSections?: import('./system-prompt.js').SystemPromptSection[];
    systemPromptSectionText?: import('./system-prompt.js').SystemPromptSectionText;
    personalityId?: string | null;
    compactionContextTokens: number;
    /** Null follows model capacities automatically; a number opts into an earlier working budget. */
    workingContextTokens: number | null;
    compactionThresholdPercent: number;
    /** Null or omitted follows the session's model. */
    compactionModelId?: string | null;
    /** Omitted settings retain the existing Observational Memory behavior. */
    compactionStrategy?: import('./compaction.js').CompactionStrategy;
    /** Null follows the Observer model. */
    compactionReflectorModelId?: string | null;
    /** Null preserves the model-aware legacy threshold calculation. Values count tokens. */
    compactionMessageTokens?: number | null;
    compactionObservationTokens?: number | null;
    compactionCaveman?: boolean;
    compactionObserveAttachments?: import('./compaction.js').ObserveAttachments;
    compactionReserveTokens?: number;
    compactionKeepRecentTokens?: number;
    /** Null uses the Codex-style 90% trigger; a number caps that trigger. */
    compactionCodexMaxTokens?: number | null;
    compactionCodexKeepUserTokens?: number;
    /**
     * Whether the agent has Code Mode: one tool through which it writes a TypeScript program that combines the
     * reading tools. Off when omitted.
     */
    codeMode?: boolean;
    /** Whether new runs write local conversation traces. Off when omitted. */
    conversationTracing?: boolean;
    /** Maximum age of locally recorded traces and their telemetry, in days. */
    traceRetentionDays?: number;
}

export interface PermissionRulesView {
    categories?: Record<string, PermissionPolicyView>;
    tools?: Record<string, PermissionPolicyView>;
}

export type PermissionPolicyView = 'allow' | 'ask' | 'deny';
