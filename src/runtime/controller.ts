import { mkdir, writeFile } from 'node:fs/promises';
import { extname, join, relative, resolve, sep } from 'node:path';
import { AgentsMDInjector } from '@mastra/core/processors';
import { DEFAULT_GOAL_JUDGE_PROMPT, type ToolExecuteContext, createTool } from '@mastra/core/tools';
import type { AgentControllerEvent, AgentControllerMode, PermissionRules } from '@mastra/core/agent-controller';
import { AgentController } from '@mastra/core/agent-controller';
import type { ToolsInput } from '@mastra/core/agent';
import type { MastraCompositeStore } from '@mastra/core/storage';
import type { MastraModelGatewayInterface } from '@mastra/core/llm';
import { RequestContext } from '@mastra/core/request-context';
import { mergeWorkspaceSkills, resolveAgentSkills } from '@mastra/core/skills';
import { createCodingAgent } from '@mastra/core/coding-agent';
import {
    type WorkspaceFilesystem as AgentWorkspaceFilesystem,
    type CustomLSPServer,
    Workspace,
    type WorkspaceConfig,
    callLifecycle,
    createWorkspaceTools,
} from '@mastra/core/workspace';
import { z } from 'zod';
import type { InputProcessor, OutputProcessor } from '@mastra/core/processors';
import {
    type AgentInfo,
    type ExternalFolderGrant,
    type ModelInfo,
    TOOL_EXECUTION_FINISHED,
} from '../shared/protocol.js';
import { supportsDaybreakBlue } from '../shared/daybreak.js';
import { SUBAGENT_BOUNDARIES } from './prompts/default-system-prompt.js';
import { EXTERNAL_FILE_TOOLS } from '../shared/external-file-tools.js';
import { MCP_SKILL_TOOL } from '../shared/mcp-skills.js';
import { DEFAULT_EXECUTION_SETTINGS, type ExecutionSettings } from '../shared/execution-limits.js';
import { DAYBREAK_SETTING } from './daybreak.js';
import { createExternalFileTools } from './external-file-tools.js';
import { externalHostFileApprovalRequired, protectExternalFileApprovalGates } from './external-file-approval.js';
import { type McpSkillServer, createMcpSkillTools } from './mcp-skills.js';
import type { AgentMemory } from './agent-memory.js';
import { buildAgentPrompt } from './prompts/agent-prompt.js';
import { type HandoffOffer, REQUEST_AGENT_HANDOFF } from '../shared/handoff.js';
import { INTERACTIVE_HANDOFFS, createHandoffTool } from './handoff.js';
import {
    ASK_USER_GUIDANCE,
    DELEGATION_GUIDANCE,
    EXPLORE_GUIDANCE,
    EXTERNAL_FILE_GUIDANCE,
    EXTERNAL_FOLDERS_GUIDANCE,
    GOAL_JUDGE_GUIDANCE,
    LSP_DIAGNOSTICS_GUIDANCE,
    READ_MEMORY_GUIDANCE,
    UPDATE_MEMORY_GUIDANCE,
} from './prompts/controller.js';
import { BUILTIN_AGENTS } from './prompts/builtin-agents.js';
import { createChatGptAffinity } from './chatgpt-affinity.js';
import { ExecutionProgressProcessor, GOAL_MAX_RUNS, NATIVE_EXECUTION_MAX_STEPS } from './execution-progress.js';
import { GoalProgress, GoalProgressProcessor } from './goal-progress.js';
import { CompletionEvidence } from './completion-evidence.js';
import type { CompactionMemory } from './compaction.js';
import type { ChannelSessionHooks } from './channel-session-hooks.js';
import type { ModelCapabilitiesStore } from './model-capabilities.js';
import { createCodeModeTools } from './code-mode.js';
import { readAgentInstructions } from './customizations/agents.js';
import { PathInstructionsInjector } from './customizations/path-instructions.js';
import { type CustomizationSnapshot, type InstructionSet, renderInstructionContext } from './customizations/index.js';
import { APPROVAL_EXEMPT, type Execute, HookRuntime, HookToolsProcessor, scopeOf } from './hook-events.js';
import {
    DELEGATING_MODEL_ID,
    type DelegatingAgent,
    type NestedSubagentDefinition,
    type NestedSubagentHost,
    createNestedSubagentTool,
    runFreshSubagent,
    subagentMaxSteps,
} from './nested-subagent.js';
import {
    REASONING_SETTING,
    SUBAGENT_REASONING_EFFORT,
    reasoningProviderOptions,
    subagentReasoningEffort,
} from './reasoning.js';
import { SkillsGuidanceProcessor } from './skills-guidance.js';
import { ReadReuseProcessor } from './read-reuse.js';
import { TaskCompletionProcessor } from './task-completion.js';
import { FORKED_SUBAGENT } from './subagent-depth.js';
import { disabledRequestTools } from './request-tools.js';
import { SUBAGENT_USAGE, addModelUsage, subagentUsage } from './token-usage.js';
import { firstNonEmpty } from './util.js';
import { WorkspaceFilesystem } from './workspace-filesystem.js';
import { createBuiltinSandboxBackends } from './sandbox-backends/builtins.js';
import type { SandboxBackendRegistry } from './sandbox-backends/registry.js';
import type { SandboxProfileSelection } from './sandbox-backends/selection.js';
import { SANDBOX_OWNER_CONTEXT, WorkspaceSandboxBindings } from './sandbox-backends/workspace-bindings.js';
import { type ResolveSandboxBinding, resolveHostLspPath } from './sandbox-backends/host-lsp.js';
import {
    CODE_MODE_TOOLS,
    EXPLORER_SUBAGENT_ID,
    GENERIC_SUBAGENT_ID,
    TOOL,
    TOOL_SETS,
    createToolCategoryResolver,
    resolveToolRefs,
    workspaceToolsConfig,
} from './tools.js';

/** Session state the harness reads and writes beyond Mastra's own keys. */
export interface HarnessState {
    permissionRules?: PermissionRules;
}

/**
 * The workspace with Mastra's tool hooks attached, which is how a subagent's tool calls meet Copilot hooks: Mastra
 * builds those tools on its own, away from the main agent's input processor. A subagent's call is then run here with
 * its hooks, on the same tool without them.
 */
class HookWorkspace extends Workspace {
    // Mastra resolves dynamic providers on a workspace proxy during a tool call.
    private plain = false;

    public constructor(
        config: WorkspaceConfig,
        private readonly workspacePath: string,
        private readonly resolveLspBinding: ResolveSandboxBinding,
        private readonly sharedLsp?: Workspace,
        private readonly agentFilesystem?: AgentWorkspaceFilesystem,
    ) {
        super(config);
    }

    // The SDK constructs its LSP manager with the static filesystem in config.
    // Keep that host-project view separate from Docker's agent path namespace.
    public override get filesystem() {
        return this.agentFilesystem ?? super.filesystem;
    }

    public override resolveFilesystem(context: Parameters<Workspace['resolveFilesystem']>[0]) {
        return this.agentFilesystem ? Promise.resolve(this.agentFilesystem) : super.resolveFilesystem(context);
    }

    public override get lsp() {
        return this.sharedLsp?.lsp ?? super.lsp;
    }

    public override async destroy(): Promise<void> {
        try {
            await super.destroy();
        } finally {
            // When LSP uses a separate static host filesystem, the SDK only destroys that filesystem.
            if (this.agentFilesystem) {
                await callLifecycle(this.agentFilesystem, 'destroy');
            }
        }
    }

    /** The pinned SDK uses this optional mapping for native inspection and diagnostics after edits. */
    public async resolveHostLspPath(path: string, requestContext?: RequestContext): Promise<string> {
        return resolveHostLspPath(await this.resolveLspBinding(requestContext), this.workspacePath, path);
    }

    public override getToolsConfig() {
        const config = super.getToolsConfig();

        return config && this.plain ? { ...config, hooks: undefined } : config;
    }

    /** The workspace tools without the hooks. */
    public async plainTools(): Promise<Record<string, { execute?: Execute } | undefined>> {
        this.plain = true;

        try {
            return await createWorkspaceTools(this, { workspace: this });
        } finally {
            this.plain = false;
        }
    }
}

/** Bypass the SDK's per-request provider caches so every tool call checks the owner's current generation. */
class ChatHookWorkspace extends HookWorkspace {
    public constructor(
        config: WorkspaceConfig,
        workspacePath: string,
        sharedLsp: Workspace,
        private readonly resolveBinding: ResolveSandboxBinding,
    ) {
        super(
            {
                ...config,
                filesystem: async ({ requestContext }) => (await resolveBinding(requestContext)).filesystem,
                sandbox: async ({ requestContext }) => (await resolveBinding(requestContext)).sandbox,
                instructions: { dynamicSandbox: 'resolve' },
            },
            workspacePath,
            resolveBinding,
            sharedLsp,
        );
    }

    public override async resolveFilesystem({ requestContext }: Parameters<Workspace['resolveFilesystem']>[0]) {
        return (await this.resolveBinding(requestContext)).filesystem;
    }

    public override async resolveSandbox({ requestContext }: Parameters<Workspace['resolveSandbox']>[0]) {
        return (await this.resolveBinding(requestContext)).sandbox;
    }
}

interface ControllerSession {
    modeId?: string;
    modelId?: string;
}

interface ControllerLink {
    session?: ControllerSession;
    threadId?: string;
    sandboxThreadId?: string;
    getThreadSetting?: (key: string) => Promise<unknown>;
    emitEvent?: (event: AgentControllerEvent) => void;
}

export const NO_MODEL_MESSAGE =
    'No model is configured. Add a provider API key to the environment, or start Ollama, then pick a model for this session.';

/** Tracks how often each model was picked, so the model picker can sort by use. */
export interface ModelUseCounts {
    counts: Record<string, number>;
    track: (modelId: string) => void;
}

export interface ControllerInputs {
    controllerId: string;
    channelSessionHooks?: ChannelSessionHooks;
    workspacePath?: string;
    workspaceName: string;
    /** Only this workspace's trusted project defaults and the global application environment. */
    environment?: NodeJS.ProcessEnv;
    sandboxBackends?: SandboxBackendRegistry;
    defaultSandboxProfile?: SandboxProfileSelection;
    sandboxProfiles?: readonly SandboxProfileSelection[];
    gitCoAuthor: () => string;
    systemPrompt: () => string | null;
    systemPromptSettings?: () => Pick<
        import('../shared/protocol.js').AppSettings,
        'disabledSystemPromptSections' | 'personalityId' | 'systemPromptSectionText'
    >;
    executionSettings?: () => ExecutionSettings;
    externalFolders: (includeTemporaryDirectory?: boolean) => readonly ExternalFolderGrant[];
    temporaryAccessEnabled?: () => boolean;
    customizations: CustomizationSnapshot;
    mcpTools: ToolsInput;
    mcpSkillServers?: () => McpSkillServer[];
    /** Extra tools the controller shares with all modes and custom agents. */
    extraTools?: ToolsInput;
    lsp?: {
        root: string;
        servers: Record<string, CustomLSPServer>;
        binaryOverrides: Record<string, string>;
        disableServers: string[];
    };
    lspSearchPaths: string[];
    /** Where Plan mode keeps its plans: the folder itself, and the folder that paths given to the model are relative to. */
    plans?: { directory: string; base: string };
    storage: MastraCompositeStore;
    memory: CompactionMemory;
    modelCapabilities?: ModelCapabilitiesStore;
    agentMemory: AgentMemory;
    appVersion: string;
    defaultPermissions: PermissionRules;
    gateways: MastraModelGatewayInterface[];
    includeDefaultGateways?: boolean;
    modelUseCount: ModelUseCounts;
    /** Runs the Copilot hooks of the workspace's sessions. */
    hooks: HookRuntime;
    /** Finds the model id to use for a model reference written in a custom agent file. */
    resolveAgentModel: (reference: string) => string | undefined;
    subagentModels?: () => Promise<Pick<ModelInfo, 'id' | 'displayName' | 'hasApiKey' | 'reasoningEfforts'>[]>;
    offerHandoff?: (
        offer: HandoffOffer,
        link: import('@mastra/core/agent-controller').AgentControllerRequestContext,
        signal?: AbortSignal,
    ) => Promise<boolean>;
    /**
     * Whether Code Mode is on, read for each request because the setting changes while the controller lives. It is
     * what a subagent is built with, so changing it has the controllers rebuilt.
     */
    codeMode: () => boolean;
    log: { warn: (message: string, details?: Record<string, unknown>) => void };
}

export interface BuiltController {
    controller: AgentController<HarnessState>;
    /** The agent every mode runs on. */
    agent: ReturnType<typeof createCodingAgent>;
    progress: GoalProgress;
    workspace?: Workspace;
    /** Editor queries have no chat context: use only the workspace's default binding. */
    resolveEditorHostLspPath?: (path: string) => Promise<string>;
    releaseChatSandbox?: (threadId: string) => Promise<void>;
    disposeChatSandboxes?: () => Promise<void>;
    /** Has the Code Mode tools read the tools their programs may call. Call it once the controller is built. */
    prepareCodeMode: () => Promise<boolean>;
    /** The model used when a session names none: the one new sessions start with. Call it whenever the model catalog changes. */
    setDefaultModel: (modelId: string | undefined) => void;
    modes: AgentControllerMode[];
}

/** Tool names the harness itself exposes, by kind. Custom agent files reference them through Copilot's aliases. */
const WORKSPACE_TOOL_NAMES = [
    TOOL.view,
    TOOL.findFiles,
    TOOL.searchContent,
    TOOL.fileInfo,
    TOOL.lspInspect,
    TOOL.writeFile,
    TOOL.editFile,
    TOOL.deletePath,
    TOOL.mkdir,
    TOOL.applyPatch,
    TOOL.executeCommand,
    TOOL.getProcessOutput,
    TOOL.killProcess,
] as const;

const BUILTIN_TOOL_NAMES = [
    TOOL.subagent,
    TOOL.subagentModels,
    TOOL.askUser,
    REQUEST_AGENT_HANDOFF,
    TOOL.submitPlan,
    TOOL.taskWrite,
    TOOL.taskUpdate,
    TOOL.taskComplete,
    TOOL.taskCheck,
    TOOL.taskCheckpoint,
    TOOL.skill,
    TOOL.skillRead,
    TOOL.skillSearch,
    TOOL.lspDiagnostics,
    TOOL.readMemory,
    TOOL.recall,
    TOOL.updateMemory,
    TOOL.codeMode,
] as const;

/**
 * What a subagent may be given when its file allows every tool: the workspace's tools, the skill tools among them,
 * and the Code Mode tool.
 */
const SUBAGENT_TOOL_NAMES = [
    TOOL.skill,
    TOOL.skillRead,
    TOOL.skillSearch,
    TOOL.codeMode,
    ...WORKSPACE_TOOL_NAMES,
] as const;

/**
 * The model id of a subagent whose file names no usable model. It is no model of its own: Mastra hands it to
 * `resolveSubagentModel`, which answers with the model the session that asked runs on. It does reach the controller's
 * stream as the model of a starting subagent, where nothing is shown of it.
 */
const SESSION_MODEL_PREFIX = 'htp:session-model:';

const EXPLORER: NestedSubagentDefinition = {
    id: EXPLORER_SUBAGENT_ID,
    scope: 'user',
    name: BUILTIN_AGENTS.explorer.name,
    description: BUILTIN_AGENTS.explorer.description,
    instructions: `${SUBAGENT_BOUNDARIES}\n\n${BUILTIN_AGENTS.explorer.instructions}`,
    allowedWorkspaceTools:
        resolveToolRefs(BUILTIN_AGENTS.explorer.tools, new Set(SUBAGENT_TOOL_NAMES), new Set()) ?? [],
    defaultModelId: `${SESSION_MODEL_PREFIX}${EXPLORER_SUBAGENT_ID}`,
    maxSteps: 20,
};

/**
 * The tools a custom agent file allows, by exposed name. Those its `tools` names, without those its
 * `disallowedTools` takes away; `undefined` when nothing is restricted, which means every tool. `everything` is
 * what "every tool" means where the agent runs.
 */
function toolsAllowed(
    tools: Pick<AgentInfo, 'tools' | 'disallowedTools'>,
    known: ReadonlySet<string>,
    mcpToolNames: ReadonlySet<string>,
    everything: readonly string[],
): string[] | undefined {
    const resolved = resolveToolRefs(tools.tools, known, mcpToolNames);

    if (!tools.disallowedTools) {
        return resolved;
    }

    const taken = new Set(tools.disallowedTools.flatMap((alias) => TOOL_SETS[alias] ?? [alias]));
    const base = resolved ?? everything;
    const kept = base.filter((name) => !taken.has(name));

    return kept.length === base.length ? resolved : kept;
}

/** The tools a session's agent can be given by name: the harness's own, the controller's extras and the MCP servers'. */
function toolWorld(inputs: ControllerInputs): { known: Set<string>; mcpToolNames: Set<string>; everything: string[] } {
    const known = new Set<string>([
        ...WORKSPACE_TOOL_NAMES,
        ...Object.keys(inputs.extraTools ?? {}),
        ...BUILTIN_TOOL_NAMES,
        ...(inputs.workspacePath ? EXTERNAL_FILE_TOOLS : []),
        ...(inputs.mcpSkillServers ? Object.values(MCP_SKILL_TOOL) : []),
    ]);
    const mcpToolNames = new Set(Object.keys(inputs.mcpTools));

    return { known, mcpToolNames, everything: [...known, ...mcpToolNames] };
}

/**
 * The agents an agent may start, when its file allows the agent tool at all: any that may be started, or only those
 * its `Agent(type)` list names. A name matches an agent's name or its id; other names match nothing.
 */
function startableBy(agent: AgentInfo, subagents: readonly NestedSubagentDefinition[]): NestedSubagentDefinition[] {
    if (!agent.canDelegate) {
        return [];
    }

    if (!agent.allowedSubagents) {
        return [...subagents];
    }

    const wanted = new Set(agent.allowedSubagents.map((name) => name.toLowerCase()));

    return subagents.filter(
        (definition) => wanted.has(definition.name.toLowerCase()) || wanted.has(definition.id.toLowerCase()),
    );
}

function delegating(agent: AgentInfo, isSubagent: boolean): DelegatingAgent {
    return {
        id: agent.id,
        name: agent.name,
        description: agent.description || `${agent.name} agent`,
        scope: agent.scope,
        isSubagent,
    };
}

/** A fresh subagent doesn't inherit the session agent's base prompt. */
function subagentInstructions(agent: AgentInfo, instructions: InstructionSet): string {
    const body = readAgentInstructions(agent) ?? '';
    const custom = renderInstructionContext(instructions);

    return [SUBAGENT_BOUNDARIES, body, custom].filter(Boolean).join('\n\n');
}

function toSubagent(agent: AgentInfo, inputs: ControllerInputs): NestedSubagentDefinition {
    const controllerToolNames = new Set(Object.keys(inputs.extraTools ?? {}));
    const { known, mcpToolNames } = toolWorld(inputs);
    const allowed = toolsAllowed(agent, known, mcpToolNames, SUBAGENT_TOOL_NAMES);
    const definition: NestedSubagentDefinition = {
        id: agent.id,
        name: agent.name,
        description: agent.description || `${agent.name} agent`,
        instructions: () => subagentInstructions(agent, inputs.customizations.instructions),
        scope: agent.scope,
    };

    if (allowed) {
        definition.allowedWorkspaceTools = allowed.filter((name) =>
            (SUBAGENT_TOOL_NAMES as readonly string[]).includes(name),
        );
        const controllerTools = allowed.filter((name) => controllerToolNames.has(name));

        if (controllerTools.length > 0) {
            definition.allowedControllerTools = controllerTools;
        }
    }

    Object.defineProperty(definition, 'defaultModelId', {
        enumerable: true,
        // Read each time, because the model catalog may arrive after the controller is built. Mastra refuses to
        // start a subagent that has none, so one whose file names no usable model gets the session's model.
        get: () =>
            (agent.model?.[0] ? inputs.resolveAgentModel(agent.model[0]) : undefined) ??
            SESSION_MODEL_PREFIX + agent.id,
    });

    return definition;
}

/** Resolves a custom agent's model each time it is read, because the model catalog may arrive after the controller is built. */
function defineModel(target: { defaultModelId?: string }, reference: string, inputs: ControllerInputs): void {
    Object.defineProperty(target, 'defaultModelId', {
        enumerable: true,
        get: () => inputs.resolveAgentModel(reference),
    });
}

function toMode(agent: AgentInfo, inputs: ControllerInputs): AgentControllerMode {
    const { known, mcpToolNames, everything } = toolWorld(inputs);
    const mode: AgentControllerMode = {
        id: agent.id,
        name: agent.name,
        description: agent.description || `${agent.name} agent`,
        // Mastra appends mode instructions to the base prompt, which already includes the shared files.
        instructions: readAgentInstructions(agent) ?? '',
        metadata: { kind: 'custom-agent', path: agent.path, argumentHint: agent.argumentHint },
    };
    const skills = agent.skills?.filter((name) => {
        const matches = inputs.customizations.skills.filter((skill) => skill.name === name);

        return matches.length === 0 || matches.some((skill) => !skill.disabledByUser);
    });

    if (skills?.length) {
        const listed = skills.map((name) => `\`${name}\``).join(', ');
        mode.instructions = `${mode.instructions}\n\nBefore starting, load these skills with the \`skill\` tool and follow them: ${listed}.`;
    }

    const availableTools = toolsAllowed(agent, known, mcpToolNames, everything);

    if (availableTools) {
        mode.availableTools = availableTools;
    }

    if (agent.model?.[0]) {
        defineModel(mode, agent.model[0], inputs);
    }

    return mode;
}

const diagnosticSchema = z.object({
    line: z.number(),
    character: z.number(),
    severity: z.string(),
    message: z.string(),
    source: z.string().optional(),
});

const diagnosticsOutputSchema = z.object({
    files: z.array(
        z.object({ path: z.string(), diagnostics: z.array(diagnosticSchema), error: z.string().optional() }),
    ),
    error: z.string().optional(),
});

function createLspDiagnosticsTool(workspacePath: string, resolveBinding: ResolveSandboxBinding) {
    return createTool({
        id: TOOL.lspDiagnostics,
        description:
            'Get language-server diagnostics (type errors, warnings, lint findings) for files. Call it after editing code and when investigating an error. Pass workspace-relative paths and start with the files you changed.',
        inputSchema: z.object({
            paths: z.array(z.string().describe('Workspace-relative file paths')).min(1),
        }),
        outputSchema: diagnosticsOutputSchema,
        execute: async (input, context: ToolExecuteContext<{ workspace?: Workspace }> | null | undefined) => {
            const workspace = context?.workspace;
            const lsp = workspace?.lsp;

            if (!workspace || !lsp) {
                return {
                    files: [],
                    error: 'No language server is configured for these file types. See the LSP section in Customizations.',
                };
            }

            const binding = await resolveBinding(context.requestContext);
            const files: z.infer<typeof diagnosticsOutputSchema>['files'][number][] = [];

            for (const path of input.paths) {
                try {
                    const absolutePath = resolveHostLspPath(binding, workspacePath, path);
                    const content = await binding.filesystem.readFile(path);
                    const text = typeof content === 'string' ? content : content.toString('utf8');
                    const diagnostics = await lsp.getDiagnosticsMulti(absolutePath, text);
                    files.push({
                        path,
                        // Mastra reports positions counted from 1, as the model expects them.
                        diagnostics: diagnostics.map((diagnostic) => ({
                            line: diagnostic.line,
                            character: diagnostic.character,
                            severity: diagnostic.severity,
                            message: diagnostic.message,
                            source: diagnostic.source,
                        })),
                    });
                } catch (error) {
                    files.push({
                        path,
                        diagnostics: [],
                        error: error instanceof Error ? error.message : String(error),
                    });
                }
            }

            return { files };
        },
    });
}

/**
 * The one write Plan mode has. The plan goes into the plans folder and nowhere else, so Plan mode stays read-only
 * for everything that is not the plan.
 */
function createPlanWriterTool(plans: { directory: string; base: string }) {
    return createTool({
        id: TOOL.writePlan,
        description:
            'Write the implementation plan to a Markdown file. The file goes into the plans folder; a bare file name is enough. Call submit_plan with the returned path once the plan is complete.',
        inputSchema: z.object({
            path: z.string().describe('File name for the plan, such as "add-login.md"'),
            content: z.string().describe('The plan in Markdown'),
        }),
        outputSchema: z.object({ path: z.string(), bytes: z.number() }),
        execute: async (input) => {
            // A bare name lands in the plans folder; a longer path has to stay inside it. `resolve` folds `..` first.
            const target = resolve(plans.directory, input.path);
            const inside = target.startsWith(`${plans.directory}${sep}`);

            if (!inside || extname(target).toLowerCase() !== '.md') {
                throw new Error(`Plans are Markdown files in the plans folder: ${input.path}`);
            }

            await mkdir(plans.directory, { recursive: true });
            await writeFile(target, input.content);

            return { path: relative(plans.base, target).split(sep).join('/'), bytes: Buffer.byteLength(input.content) };
        },
    });
}

/**
 * Builds one AgentController for a workspace (or for quick chats when `workspacePath` is absent).
 * Mastra owns the agent loop, tools, memory, permissions and modes; the harness only supplies configuration.
 */
export function buildController(inputs: ControllerInputs): BuiltController {
    const { workspacePath, customizations } = inputs;
    let sandboxFor: ResolveSandboxBinding | undefined;
    const requireSandboxBinding: ResolveSandboxBinding = (requestContext) => {
        if (!sandboxFor) {
            return Promise.reject(new Error('No sandbox binding is configured for this workspace.'));
        }

        return sandboxFor(requestContext);
    };
    const externalFileTools = workspacePath
        ? createExternalFileTools(
              workspacePath,
              async (requestContext) =>
                  inputs.externalFolders(
                      (await sandboxFor?.(requestContext))?.filePolicy.temporaryAccess === 'host-grant',
                  ),
              (toolName, context) => externalHostFileApprovalRequired(toolName, inputs.controllerId, context),
          )
        : {};
    const mcpSkillTools = inputs.mcpSkillServers ? createMcpSkillTools(inputs.mcpSkillServers) : undefined;
    const progress = new GoalProgress(inputs.storage);
    const goalProgressProcessor = new GoalProgressProcessor(progress);
    const completionEvidence = new CompletionEvidence(inputs.storage, progress);
    // `RequestContext.get` types its result as `{}`, which has no properties to read. The controller puts its session there.
    const controllerOf = (requestContext?: RequestContext): ControllerLink | undefined =>
        requestContext?.get('controller');
    const sessionOf = (requestContext?: RequestContext): ControllerSession | undefined =>
        controllerOf(requestContext)?.session;
    let fallbackModel: string | undefined;
    // The controller exposes the session's selection on the request context of every run.
    const sessionModel = (requestContext?: RequestContext): string | undefined =>
        firstNonEmpty(sessionOf(requestContext)?.modelId, fallbackModel);
    const modelDiscovery = createTool({
        id: TOOL.subagentModels,
        description:
            'List configured subagent model IDs and known reasoning settings. Filter by ID or display name and paginate; the catalog can be incomplete and availability does not guarantee a provider request succeeds.',
        inputSchema: z.object({
            query: z.string().optional().describe('Case-insensitive ID or display name filter.'),
            offset: z.number().int().min(0).optional().describe('Zero-based offset; use nextOffset for another page.'),
        }),
        execute: async ({ query, offset }, context: ToolExecuteContext<unknown> | null | undefined) => {
            if (!inputs.subagentModels) {
                return { error: 'Model catalog is unavailable.' };
            }

            try {
                const filter = query?.trim().toLowerCase() ?? '';
                const models = (await inputs.subagentModels())
                    .filter(
                        (model) =>
                            model.hasApiKey &&
                            (model.id.toLowerCase().includes(filter) ||
                                model.displayName?.toLowerCase().includes(filter)),
                    )
                    .map(({ id, displayName, reasoningEfforts }) => ({
                        id,
                        displayName,
                        reasoningEfforts: reasoningEfforts ?? null,
                    }))
                    .sort((a, b) => a.id.localeCompare(b.id));
                const start = offset ?? 0;
                const requestContext = context?.requestContext;
                const currentModelId =
                    requestContext?.get(DELEGATING_MODEL_ID) ?? sessionOf(requestContext)?.modelId ?? null;

                return {
                    currentModelId,
                    models: models.slice(start, start + 50),
                    nextOffset: start + 50 < models.length ? start + 50 : null,
                };
            } catch {
                return { error: 'Model catalog could not be loaded; retry later.' };
            }
        },
    });
    const controllerTools: ToolsInput = {
        [TOOL.subagentModels]: modelDiscovery,
        ...inputs.mcpTools,
        ...(inputs.extraTools ?? {}),
        ...inputs.agentMemory.tools(),
        [TOOL.taskCheckpoint]: progress.tool(),
        ...(workspacePath
            ? { [TOOL.lspDiagnostics]: createLspDiagnosticsTool(workspacePath, requireSandboxBinding) }
            : {}),
        ...(inputs.plans ? { [TOOL.writePlan]: createPlanWriterTool(inputs.plans) } : {}),
    };
    const mcpToolNames = Object.keys(inputs.mcpTools);
    const mcpSkillToolNames = Object.keys(mcpSkillTools ?? {});
    const builtinToolWorld = toolWorld(inputs);
    builtinToolWorld.known.add(TOOL.writePlan);
    const usableAgents = customizations.agents.filter((agent) => !agent.error && !agent.disabledByUser);
    const customModes = usableAgents.filter((agent) => agent.userInvocable).map((agent) => toMode(agent, inputs));
    const subagents: NestedSubagentDefinition[] = usableAgents
        .filter((agent) => !agent.disableModelInvocation)
        .map((agent) => toSubagent(agent, inputs));
    const generic: NestedSubagentDefinition = {
        id: GENERIC_SUBAGENT_ID,
        scope: 'user',
        name: BUILTIN_AGENTS.generic.name,
        description: BUILTIN_AGENTS.generic.description,
        instructions: () =>
            [
                SUBAGENT_BOUNDARIES,
                BUILTIN_AGENTS.generic.instructions,
                renderInstructionContext(customizations.instructions),
            ].join('\n\n'),
        defaultModelId: `${SESSION_MODEL_PREFIX}${GENERIC_SUBAGENT_ID}`,
        maxSteps: 40,
    };
    const allSubagents = [EXPLORER, generic, ...subagents];
    const nestedTargets = [generic, ...subagents];
    const defaultStarter: DelegatingAgent = {
        id: 'build',
        name: 'Agent',
        description: 'Workspace agent.',
        scope: 'user',
        isSubagent: false,
    };
    const agentOf = (id: string): AgentInfo => usableAgents.find((agent) => agent.id === id)!;

    const modes: AgentControllerMode[] = [
        {
            id: 'build',
            name: BUILTIN_AGENTS.agent.name,
            description: BUILTIN_AGENTS.agent.description,
            instructions: BUILTIN_AGENTS.agent.instructions || undefined,
            metadata: { default: true, kind: 'builtin' },
        },
        {
            id: 'ask',
            name: BUILTIN_AGENTS.ask.name,
            description: BUILTIN_AGENTS.ask.description,
            instructions: BUILTIN_AGENTS.ask.instructions,
            availableTools: [
                ...(resolveToolRefs(BUILTIN_AGENTS.ask.tools, builtinToolWorld.known, builtinToolWorld.mcpToolNames) ??
                    []),
                ...mcpToolNames,
                ...mcpSkillToolNames,
            ],
            metadata: { kind: 'builtin' },
        },
        {
            id: 'plan',
            name: BUILTIN_AGENTS.plan.name,
            description: BUILTIN_AGENTS.plan.description,
            instructions: BUILTIN_AGENTS.plan.instructions,
            availableTools: [
                ...(resolveToolRefs(BUILTIN_AGENTS.plan.tools, builtinToolWorld.known, builtinToolWorld.mcpToolNames) ??
                    []),
                ...mcpToolNames,
                ...mcpSkillToolNames,
            ],
            transitionsTo: 'build',
            metadata: { kind: 'builtin' },
        },
        {
            id: 'review',
            name: BUILTIN_AGENTS.review.name,
            description: BUILTIN_AGENTS.review.description,
            instructions: BUILTIN_AGENTS.review.instructions,
            availableTools: resolveToolRefs(BUILTIN_AGENTS.review.tools, builtinToolWorld.known, new Set()) ?? [],
            metadata: { kind: 'builtin' },
        },
        ...customModes,
        {
            id: 'agent-router',
            name: 'Agent Router',
            description: 'Choose a session agent by matching the next message against available agent descriptions.',
            availableTools: [],
            metadata: { kind: 'builtin', routingOnly: true },
        },
    ];

    // A subagent's call of a workspace tool runs on the tool without the hooks, with the hooks around it, as a call
    // from a Code Mode program does.
    let hookWorkspace: HookWorkspace | undefined;
    let chatWorkspace: HookWorkspace | undefined;
    let sandboxBindings: WorkspaceSandboxBindings | undefined;
    const releaseChatSandbox = async (threadId: string): Promise<void> => {
        await sandboxBindings
            ?.releaseChat(threadId)
            .catch((error: unknown) =>
                inputs.log.warn('Could not remove chat sandbox', { threadId, error: String(error) }),
            );
    };
    let plainTools: Promise<ToolsInput> | undefined;
    /** The workspace's tools without the hooks, and the diagnostics tool; read once. */
    const plainToolsOf = (): Promise<ToolsInput> => {
        plainTools ??= (async () => {
            const toolWorkspace = chatWorkspace ?? hookWorkspace;

            return {
                ...(await toolWorkspace?.plainTools().catch(() => ({}))),
                ...(workspacePath
                    ? { [TOOL.lspDiagnostics]: createLspDiagnosticsTool(workspacePath, requireSandboxBinding) }
                    : {}),
            };
        })();

        return plainTools;
    };

    inputs.hooks.setRawTool(async (toolName) => {
        const tool = (await plainToolsOf())[toolName] as { execute?: Execute } | undefined;

        return tool?.execute;
    });
    const codeMode = createCodeModeTools({ plainTools: plainToolsOf, hooks: inputs.hooks, storage: inputs.storage });
    const handoffTool =
        inputs.offerHandoff && createHandoffTool(modes, inputs.subagentModels ?? (async () => []), inputs.offerHandoff);

    if (workspacePath) {
        const workspaceSandboxes = new WorkspaceSandboxBindings(
            inputs.sandboxBackends ?? createBuiltinSandboxBackends(),
            {
                workspacePath,
                localEnvironment: inputs.environment ?? process.env,
                externalFolders: inputs.externalFolders,
                temporaryAccessEnabled: inputs.temporaryAccessEnabled ?? (() => false),
            },
            inputs.defaultSandboxProfile,
            inputs.sandboxProfiles,
        );

        sandboxBindings = workspaceSandboxes;
        const defaultBinding = workspaceSandboxes.default;
        const resolveBinding = (requestContext?: RequestContext) => {
            const owner: ControllerLink | undefined = requestContext?.get(SANDBOX_OWNER_CONTEXT);

            return workspaceSandboxes.resolve(owner ?? controllerOf(requestContext), requestContext);
        };

        sandboxFor = resolveBinding;
        const workspaceConfig = {
            id: `ws:${inputs.controllerId}`,
            name: inputs.workspaceName,
            skills: customizations.skills
                .filter((skill) => skill.scope === 'workspace' && !skill.disabledByUser && !skill.error)
                .map((skill) => relative(workspacePath, join(skill.path, 'SKILL.md'))),
            checkSkillFileMtime: true,
            tools: {
                ...workspaceToolsConfig(inputs.channelSessionHooks?.backgroundProcessExited),
                ...inputs.hooks.workspaceToolConfig(),
            },
        };

        // Skills belong to the host project, not a chat's selected command sandbox.
        const skillSource = new WorkspaceFilesystem(workspacePath, () => inputs.externalFolders(false));
        const agentFilesystem = defaultBinding.filesystem;
        const lspHostFilesystem =
            inputs.lsp && defaultBinding.filePolicy.hostLsp !== 'agent-filesystem' ? skillSource : undefined;

        hookWorkspace = new HookWorkspace(
            {
                ...workspaceConfig,
                skillSource,
                filesystem: lspHostFilesystem ?? agentFilesystem,
                sandbox: defaultBinding.sandbox,
                ...(inputs.lsp
                    ? {
                          lsp: {
                              root: inputs.lsp.root,
                              servers: inputs.lsp.servers,
                              binaryOverrides: inputs.lsp.binaryOverrides,
                              disableServers: inputs.lsp.disableServers,
                              searchPaths: inputs.lspSearchPaths,
                              maxOpenClients: 4,
                              diagnosticTimeout: 4_000,
                          },
                      }
                    : {}),
            },
            workspacePath,
            resolveBinding,
            undefined,
            lspHostFilesystem ? agentFilesystem : undefined,
        );

        if (inputs.sandboxProfiles) {
            chatWorkspace = new ChatHookWorkspace(
                { ...workspaceConfig, skillSource },
                workspacePath,
                hookWorkspace,
                resolveBinding,
            );
        }
    }

    const workspace: Workspace | undefined = hookWorkspace;

    const userSkillDirs = customizations.skills
        .filter((skill) => skill.scope === 'user' && !skill.shadowed && !skill.error && !skill.disabledByUser)
        .map((skill) => skill.path);
    const userSkills = resolveAgentSkills(userSkillDirs);
    const skillsGuidance = new SkillsGuidanceProcessor(async () =>
        workspace?.skills ? (await mergeWorkspaceSkills(userSkills, workspace.skills)).merged : userSkills,
    );
    // Both injectors follow Mastra's `AgentsMDInjector` contract: per-step input processors that persist reminders as signals.
    const inputProcessors: (AgentsMDInjector | PathInstructionsInjector)[] = [];

    if (workspacePath) {
        inputProcessors.push(
            new AgentsMDInjector({
                maxTokens: 4_000,
                getBasePath: () => workspacePath,
                getIgnoredInstructionPaths: () =>
                    customizations.instructions.files
                        .filter(
                            (file) =>
                                file.scope === 'workspace' &&
                                file.kind === 'agents-md' &&
                                (file.activation === 'always' || file.disabledByUser),
                        )
                        .map((file) => file.path),
            }),
        );
    }

    const instructionProcessors: InputProcessor[] = [
        ...inputProcessors,
        new PathInstructionsInjector(() =>
            workspacePath ? { instructions: customizations.instructions, workspaceRoot: workspacePath } : undefined,
        ),
    ];
    const subagentInput = z.object({
        agentType: z.enum(allSubagents.map(({ id }) => id)).describe('ID of the subagent to start.'),
        task: z.string().describe('A focused assignment with the relevant context and expected result.'),
        modelId: z
            .string()
            .optional()
            .describe(
                'Exact provider-qualified model ID for a fresh run; use list_subagent_models to discover choices. If omitted, use the agent file model or session model.',
            ),
        forked: z
            .boolean()
            .optional()
            .describe(
                'Copy the parent conversation when the agent supports forking. Generic and Explorer always start fresh.',
            ),
        reasoningEffort: subagentReasoningEffort,
        maxSteps: subagentMaxSteps,
    });
    // These callbacks are registered before construction completes and run only after the bindings are ready.
    const bindings: { nestedHost?: NestedSubagentHost; controller?: AgentController<HarnessState> } = {};
    const inputProcessorsList: InputProcessor[] = [
        ...instructionProcessors,
        skillsGuidance,
        {
            id: 'htp-subagent-tools',
            processInputStep: ({ tools, requestContext }) => {
                const subagent = tools?.[TOOL.subagent] as { execute?: Execute } | undefined;
                const execute = subagent?.execute;
                const { modeId, agent: callingAgent } = scopeOf(requestContext);
                const mode = modes.find(({ id }) => id === modeId);

                if (
                    !execute ||
                    mode?.tools?.[TOOL.subagent] ||
                    callingAgent?.forked ||
                    requestContext?.get(FORKED_SUBAGENT)
                ) {
                    return undefined;
                }

                return {
                    tools: {
                        ...tools,
                        [TOOL.subagent]: {
                            ...subagent,
                            inputSchema: subagentInput,
                            execute: async (args: unknown, context: Record<string, unknown>) => {
                                const parsed = subagentInput.safeParse(args);

                                if (!parsed.success) {
                                    return { content: 'Invalid subagent arguments.', isError: true };
                                }

                                // The step processor receives a flat call ID, while Mastra's subagent tools read it
                                // from the agent context. Keep start events and transcript tool messages keyed alike.
                                const toolContext =
                                    typeof context.toolCallId === 'string'
                                        ? {
                                              ...context,
                                              agent: {
                                                  ...(context.agent as object | undefined),
                                                  toolCallId: context.toolCallId,
                                              },
                                          }
                                        : context;
                                const input = parsed.data;

                                if (input.agentType === EXPLORER.id || input.agentType === GENERIC_SUBAGENT_ID) {
                                    input.forked = false;
                                }

                                const target = allSubagents.find(({ id }) => id === input.agentType)!;

                                if (!(input.forked ?? target.forked)) {
                                    if (!bindings.nestedHost) {
                                        throw new Error('Subagent host is not initialized.');
                                    }

                                    return runFreshSubagent(
                                        defaultStarter,
                                        target,
                                        input,
                                        bindings.nestedHost,
                                        toolContext as ToolExecuteContext<unknown>,
                                    );
                                }

                                if (input.maxSteps !== undefined) {
                                    return {
                                        content: 'maxSteps is supported only for fresh subagent runs.',
                                        isError: true,
                                    };
                                }

                                if (toolContext.requestContext instanceof RequestContext) {
                                    const forkContext = new RequestContext(toolContext.requestContext.entries());
                                    const owner = controllerOf(forkContext);

                                    if (owner && !forkContext.get(SANDBOX_OWNER_CONTEXT)) {
                                        const threadId = owner.sandboxThreadId ?? owner.threadId;

                                        if (threadId) {
                                            // The SDK can rebuild the controller entry for the fork's transcript.
                                            // Retain the owning chat and its live selection reader separately.
                                            forkContext.set(SANDBOX_OWNER_CONTEXT, {
                                                sandboxThreadId: threadId,
                                                getThreadSetting: owner.getThreadSetting,
                                            });
                                        }
                                    }

                                    const modelId = sessionModel(forkContext);

                                    if (
                                        input.reasoningEffort &&
                                        !reasoningProviderOptions(
                                            modelId,
                                            { modelId, effort: input.reasoningEffort },
                                            modelId
                                                ? inputs.modelCapabilities?.current().get(modelId)?.reasoningEfforts
                                                : undefined,
                                        )
                                    ) {
                                        return {
                                            content: 'The selected model does not support that reasoning effort.',
                                            isError: true,
                                        };
                                    }

                                    forkContext.set(FORKED_SUBAGENT, true);

                                    if (input.reasoningEffort) {
                                        forkContext.set(SUBAGENT_REASONING_EFFORT, input.reasoningEffort);
                                    }

                                    const stats = subagentUsage(target.name);
                                    stats.modelId = modelId;
                                    forkContext.set(SUBAGENT_USAGE, stats);
                                    const result = await execute.call(subagent, input, {
                                        ...toolContext,
                                        requestContext: forkContext,
                                    });

                                    if (typeof result !== 'object' || result === null) {
                                        return result;
                                    }

                                    return { ...result, subagentUsage: stats };
                                }

                                return execute.call(subagent, input, toolContext);
                            },
                        },
                    },
                };
            },
        },
        {
            id: 'htp-request-tools',
            processInputStep: ({ tools, activeTools, requestContext }) => {
                const disabled = disabledRequestTools(requestContext);

                if (disabled?.length) {
                    return {
                        activeTools: (activeTools ?? Object.keys(tools ?? {})).filter(
                            (name) => !disabled.includes(name),
                        ),
                    };
                }

                return undefined;
            },
        },
    ];
    const forkUsageProcessor: OutputProcessor = {
        id: 'htp-forked-subagent-usage',
        processOutputStep: ({ requestContext, usage, messageList }) => {
            const stats = requestContext?.get<typeof SUBAGENT_USAGE, ReturnType<typeof subagentUsage> | undefined>(
                SUBAGENT_USAGE,
            );

            if (stats) {
                addModelUsage(stats.usage, usage);
            }

            return messageList;
        },
    };
    const executionProgress = new ExecutionProgressProcessor(() => {
        const settings = inputs.executionSettings?.() ?? DEFAULT_EXECUTION_SETTINGS;

        return {
            maxSteps: settings.executionMaxSteps,
            maxTokens: settings.executionMaxTokens,
            stagnantSteps: settings.executionStagnantSteps,
            maxGoalRuns: settings.goalMaxRuns,
        };
    });
    const taskCompletion = new TaskCompletionProcessor();
    inputProcessorsList.push(goalProgressProcessor, executionProgress, new ReadReuseProcessor(), taskCompletion);

    // Last, so that what the other processors add to the conversation is there when the hooks see it.
    if (!inputs.hooks.empty) {
        inputProcessorsList.push(new HookToolsProcessor(inputs.hooks));
    }

    // Wrap the final tool definitions so feedback follows execution and its hooks.
    inputProcessorsList.push({
        id: 'htp-tool-execution-feedback',
        processInputStep: ({ tools, requestContext }) => {
            const emit = controllerOf(requestContext)?.emitEvent;

            if (!tools || !emit || requestContext?.get(FORKED_SUBAGENT) || scopeOf(requestContext).agent?.forked) {
                return undefined;
            }

            return {
                tools: Object.fromEntries(
                    Object.entries(tools).map(([name, tool]) => {
                        if (typeof tool !== 'object' || !tool || name === TOOL.subagent) {
                            return [name, tool];
                        }

                        const definition = tool as {
                            execute?: Execute;
                            suspendSchema?: unknown;
                            hasSuspendSchema?: boolean;
                        };
                        const execute = definition.execute;

                        if (!execute || definition.suspendSchema || definition.hasSuspendSchema) {
                            return [name, tool];
                        }

                        const wrapped = {
                            ...tool,
                            execute: async (args: unknown, context: Record<string, unknown>) => {
                                try {
                                    return await execute.call(tool, args, context);
                                } finally {
                                    const aborted =
                                        context.abortSignal instanceof AbortSignal && context.abortSignal.aborted;

                                    if (typeof context.toolCallId === 'string' && !aborted) {
                                        // Only send a lifecycle marker. The SDK delivers transformed output later.
                                        emit({
                                            type: 'tool_update',
                                            toolCallId: context.toolCallId,
                                            partialResult: TOOL_EXECUTION_FINISHED,
                                        });
                                    }
                                }
                            },
                        };

                        if (Reflect.get(tool, APPROVAL_EXEMPT) === true) {
                            Object.defineProperty(wrapped, APPROVAL_EXEMPT, { value: true });
                        }

                        return [name, wrapped];
                    }),
                ),
            };
        },
    });

    const chatGptAffinity = createChatGptAffinity();

    const agent = createCodingAgent({
        id: `${inputs.controllerId}:agent`,
        name: 'Harness the Power',
        description: 'Coding agent with workspace tools, Agent Skills, custom agents and MCP tools.',
        goal: {
            judge: ({ requestContext }) => sessionModel(requestContext),
            maxRuns: GOAL_MAX_RUNS,
            tools: ({ requestContext }) => completionEvidence.tools(requestContext),
            prompt: `${DEFAULT_GOAL_JUDGE_PROMPT}\n${GOAL_JUDGE_GUIDANCE}`,
        },
        model: ({ requestContext }) => {
            const modelId = sessionModel(requestContext);

            if (!modelId) {
                throw new Error(NO_MODEL_MESSAGE);
            }

            return modelId;
        },
        defaultOptions: async ({ requestContext }: { requestContext?: RequestContext }) => {
            const controller = controllerOf(requestContext);
            const modelId = sessionModel(requestContext);
            const effort = requestContext?.get(SUBAGENT_REASONING_EFFORT);
            const selected =
                effort === undefined ? await controller?.getThreadSetting?.(REASONING_SETTING) : { modelId, effort };
            const override = modelId ? inputs.modelCapabilities?.current().get(modelId) : undefined;
            const providerOptions = reasoningProviderOptions(modelId, selected, override?.reasoningEfforts);
            const daybreak =
                supportsDaybreakBlue(modelId) && (await controller?.getThreadSetting?.(DAYBREAK_SETTING)) === modelId;
            const maxSteps = NATIVE_EXECUTION_MAX_STEPS;
            const affinity = chatGptAffinity(modelId, requestContext);

            if (daybreak || affinity) {
                return {
                    maxSteps,
                    providerOptions: {
                        ...providerOptions,
                        htp: {
                            ...(daybreak ? { daybreakBlue: true } : {}),
                            ...(affinity ? { chatGptSessionId: affinity } : {}),
                        },
                    },
                };
            }

            return providerOptions ? { maxSteps, providerOptions } : { maxSteps };
        },
        instructions: async ({ requestContext }: { requestContext?: RequestContext }) => {
            const session = sessionOf(requestContext);
            const decision = await controllerOf(requestContext)?.getThreadSetting?.('htpRouterDecision');
            const routeGuidance =
                !requestContext?.get(FORKED_SUBAGENT) &&
                decision &&
                typeof decision === 'object' &&
                'guidance' in decision &&
                typeof decision.guidance === 'string'
                    ? decision.guidance
                    : undefined;
            const modeId = session?.modeId ?? 'build';
            const mode = modes.find((candidate) => candidate.id === modeId);
            const disabled = disabledRequestTools(requestContext);
            const offers = (name: string) =>
                !disabled?.includes(name) && (mode?.availableTools?.includes(name) ?? true);
            const modeAllowsDelegation = mode && offers(TOOL.subagent);
            const modeAllowsDiagnostics =
                Object.hasOwn(controllerTools, TOOL.lspDiagnostics) && offers(TOOL.lspDiagnostics);
            // Forked runs can see ask_user, but their suspension does not reach the user.
            const modeAllowsQuestions = !requestContext?.get(FORKED_SUBAGENT) && offers(TOOL.askUser);
            const { sessionId } = scopeOf(requestContext);
            const liveSession =
                sessionId && (modeAllowsDelegation || modeAllowsDiagnostics || modeAllowsQuestions)
                    ? await bindings.controller?.getSession(sessionId, requestContext)
                    : undefined;
            const canDelegate =
                modeAllowsDelegation && liveSession?.resolveToolApproval(TOOL.subagent, requestContext) !== 'deny';
            const promptSettings = inputs.systemPromptSettings?.();
            const disabledSections = promptSettings?.disabledSystemPromptSections;
            const sectionText = promptSettings?.systemPromptSectionText;
            const guidance: string[] = [];

            if (modeAllowsQuestions && liveSession?.resolveToolApproval(TOOL.askUser, requestContext) !== 'deny') {
                guidance.push(ASK_USER_GUIDANCE);
            }

            if (
                modeAllowsDiagnostics &&
                liveSession?.resolveToolApproval(TOOL.lspDiagnostics, requestContext) !== 'deny'
            ) {
                guidance.push(LSP_DIAGNOSTICS_GUIDANCE);
            }

            const activeSandbox = await sandboxFor?.(requestContext);
            const folders = inputs.externalFolders(activeSandbox?.filePolicy.temporaryAccess === 'host-grant');
            guidance.push(...(activeSandbox?.instructions?.() ?? []));

            if (workspacePath && !requestContext?.get(FORKED_SUBAGENT)) {
                guidance.push(EXTERNAL_FILE_GUIDANCE);
            }

            if (folders.length > 0) {
                guidance.push(
                    EXTERNAL_FOLDERS_GUIDANCE,
                    ...folders.map(
                        ({ path, access }) =>
                            `  - ${JSON.stringify(path)} (${access === 'write' ? 'read/write' : 'read-only'})`,
                    ),
                );
            }

            if (canDelegate && !disabledSections?.includes('delegation')) {
                guidance.push(sectionText?.delegation ?? DELEGATION_GUIDANCE);
            }

            if (offers(TOOL.readMemory)) {
                guidance.push(READ_MEMORY_GUIDANCE);
            }

            if (offers(TOOL.updateMemory)) {
                guidance.push(UPDATE_MEMORY_GUIDANCE);
            }

            if (canDelegate && modeId === 'build' && !disabledSections?.includes('explorer')) {
                guidance.push(sectionText?.explorer ?? EXPLORE_GUIDANCE);
            }

            const personality = promptSettings?.personalityId
                ? customizations.personalities.find(({ info }) => info.id === promptSettings.personalityId)
                : undefined;
            const basePrompt = buildAgentPrompt({
                instructions: renderInstructionContext(customizations.instructions),
                toolGuidance: guidance,
                gitCoAuthor: inputs.gitCoAuthor(),
                routeGuidance,
                systemPrompt: inputs.systemPrompt(),
                personality: personality?.content,
                disabledSections,
                sectionText,
            });
            const channelPrompt = inputs.channelSessionHooks?.promptForSession?.(sessionId);

            return channelPrompt ? [basePrompt, channelPrompt].join('\n\n') : basePrompt;
        },
        workspace: undefined,
        skills: userSkillDirs,
        skillsFormat: 'markdown',
        inputProcessors: inputProcessorsList,
        outputProcessors: [
            forkUsageProcessor,
            goalProgressProcessor,
            executionProgress,
            skillsGuidance,
            taskCompletion,
        ],
    });

    const initialState: HarnessState = { permissionRules: inputs.defaultPermissions };
    /** The model a subagent runs on: the one its file names, else the one the session that asked for it runs on. */
    const subagentModel = (modelId: string | undefined, requestContext?: RequestContext): string | undefined =>
        modelId?.startsWith(SESSION_MODEL_PREFIX) ? sessionModel(requestContext) : modelId;
    const nestedHost: NestedSubagentHost = {
        controllerTools: () => Object.fromEntries(inputs.hooks.patchTools(controllerTools)) as ToolsInput,
        workspace: () => chatWorkspace ?? workspace,
        userSkillDirs,
        mastra: () => agent.getMastraInstance(),
        modelId: (definition, requestContext) => subagentModel(definition.defaultModelId, requestContext),
        reasoningOverride: (modelId) => inputs.modelCapabilities?.current().get(modelId)?.reasoningEfforts,
        executionMaxSteps: () => (inputs.executionSettings?.() ?? DEFAULT_EXECUTION_SETTINGS).executionMaxSteps,
        genericProcessors: instructionProcessors,
        genericWorkspaceTools: async (starter, requestContext) => {
            const { sessionId, modeId } = scopeOf(requestContext);

            if (!bindings.controller) {
                throw new Error('Agent controller is not initialized.');
            }

            const session = await bindings.controller.getSession(sessionId);
            const mode = modes.find(({ id }) => id === modeId);

            if (!session || !mode) {
                return [];
            }

            const allowed = (name: string) =>
                (!mode.availableTools || mode.availableTools.includes(name)) &&
                (!starter.workspaceTools || starter.workspaceTools.includes(name)) &&
                session.resolveToolApproval(name, requestContext) === 'allow';

            return WORKSPACE_TOOL_NAMES.filter(allowed);
        },
        hooks: inputs.hooks,
    };

    bindings.nestedHost = nestedHost;

    // Mastra builds the `subagent` tool for a session's agent only, one that starts any agent. An agent whose file
    // allows the agent tool is given one that starts only what the file allows. That goes for a subagent as well,
    // which is how subagents come to delegate.
    for (const definition of subagents) {
        const mayStart = startableBy(agentOf(definition.id), nestedTargets);

        if (mayStart.length > 0) {
            definition.tools = {
                [TOOL.subagentModels]: modelDiscovery,
                [TOOL.subagent]: createNestedSubagentTool(
                    { ...delegating(agentOf(definition.id), true), workspaceTools: definition.allowedWorkspaceTools },
                    mayStart,
                    nestedHost,
                ),
            };
        }
    }

    for (const mode of customModes) {
        const agent = agentOf(mode.id);

        if (!agent.canDelegate || !agent.allowedSubagents) {
            continue;
        }

        const mayStart = startableBy(agent, nestedTargets);

        if (mayStart.length > 0) {
            mode.tools = {
                [TOOL.subagent]: createNestedSubagentTool(delegating(agent, false), mayStart, nestedHost),
            };
        } else {
            // Nothing the list names may be started, so the session's agent goes without the agent tool.
            const { known, mcpToolNames, everything } = toolWorld(inputs);
            mode.availableTools = toolsAllowed(
                { tools: mode.availableTools, disallowedTools: ['agent'] },
                known,
                mcpToolNames,
                everything,
            );
        }
    }

    // With Code Mode on, a subagent has its tool when its file names it, as the agent of a session does.
    if (inputs.codeMode()) {
        for (const definition of subagents) {
            const code = codeMode.toolFor(definition.allowedWorkspaceTools);

            if (code) {
                definition.tools = { ...definition.tools, [TOOL.codeMode]: code };
            }
        }
    }

    const controller = new AgentController<HarnessState>({
        id: inputs.controllerId,
        agent,
        // The controller passes its own ceiling to initial and resumed runs, overriding agent defaults.
        maxSteps: NATIVE_EXECUTION_MAX_STEPS,
        storage: inputs.storage,
        memory: ({ requestContext }) => inputs.memory.forModel(sessionModel(requestContext)),
        workspace: chatWorkspace ?? workspace,
        modes,
        defaultModeId: 'build',
        // Subagents run the controller's tools without the processor, so those carry the hooks for that path. With
        // Code Mode on, the agent of a session has its tool when the tools of its mode name it.
        tools: async ({ requestContext }: { requestContext?: RequestContext }) => {
            const interactive =
                handoffTool &&
                requestContext?.get(INTERACTIVE_HANDOFFS) &&
                !requestContext.get(FORKED_SUBAGENT) &&
                !scopeOf(requestContext).agent;
            const shared = Object.fromEntries(
                inputs.hooks.patchTools(
                    interactive ? { ...controllerTools, [REQUEST_AGENT_HANDOFF]: handoffTool } : controllerTools,
                ),
            ) as ToolsInput;

            if (!requestContext?.get(FORKED_SUBAGENT)) {
                Object.assign(shared, externalFileTools);
            }

            if (
                mcpSkillTools &&
                !requestContext?.get(FORKED_SUBAGENT) &&
                !scopeOf(requestContext).agent &&
                inputs.mcpSkillServers?.().length
            ) {
                Object.assign(shared, mcpSkillTools);
            }

            if (!inputs.codeMode()) {
                return shared;
            }

            // The tool is asked for first, which has its tools registered; until they are read, the run goes
            // without it, and the next one asks again.
            const mode = modes.find((candidate) => candidate.id === sessionOf(requestContext)?.modeId);
            const disabled = disabledRequestTools(requestContext);
            const available = mode?.availableTools;

            if (disabled?.includes(TOOL.codeMode) || (available && !available.includes(TOOL.codeMode))) {
                return shared;
            }

            const code = codeMode.toolFor(
                CODE_MODE_TOOLS.some((name) => disabled?.includes(name))
                    ? [
                          TOOL.codeMode,
                          ...CODE_MODE_TOOLS.filter(
                              (name) => !disabled?.includes(name) && (!available || available.includes(name)),
                          ),
                      ]
                    : available,
            );

            return code && (await codeMode.prepare()) ? { ...shared, [TOOL.codeMode]: code } : shared;
        },
        subagents: allSubagents,
        initialState,
        toolCategoryResolver: createToolCategoryResolver(new Set(mcpToolNames)),
        gateways: inputs.gateways,
        includeDefaultGateways: inputs.includeDefaultGateways,
        // A subagent whose file names no usable model runs on the model the session runs on, as agents inherit the
        // default model in Copilot. Its `defaultModelId` then says so (see `SESSION_MODEL_PREFIX`), and Mastra asks
        // here for the model, with the context of the run that asked.
        resolveSubagentModel: (modelId, { requestContext }) => {
            const resolved = subagentModel(modelId, requestContext);

            if (!resolved) {
                throw new Error(NO_MODEL_MESSAGE);
            }

            return resolved;
        },
        // Explicit picker actions are counted by WorkspaceManager, not automatic native model switches.
        modelUseCountProvider: () => ({ ...inputs.modelUseCount.counts }),
    });

    if (workspacePath) {
        controller.onSessionCreated(protectExternalFileApprovalGates, { workerRestore: true });
    }

    bindings.controller = controller;
    const ownedSandboxes = sandboxBindings;
    const built: BuiltController = {
        controller,
        agent,
        progress,
        workspace,
        resolveEditorHostLspPath: hookWorkspace?.resolveHostLspPath.bind(hookWorkspace),
        releaseChatSandbox: ownedSandboxes && releaseChatSandbox,
        disposeChatSandboxes: ownedSandboxes
            ? async () => {
                  ownedSandboxes.revoke();

                  try {
                      await chatWorkspace?.destroy();
                  } finally {
                      await ownedSandboxes
                          .disposeOverrides()
                          .catch((error: unknown) =>
                              inputs.log.warn('Could not dispose all chat sandboxes', { error: String(error) }),
                          );
                  }
              }
            : undefined,
        prepareCodeMode: codeMode.prepare,
        modes,
        setDefaultModel: (modelId) => {
            // Deliberately not written into the initial state: sessions then start with a model of their own, and
            // Mastra only applies a custom agent's model to a session that has none yet.
            fallbackModel = modelId;
        },
    };

    return built;
}
