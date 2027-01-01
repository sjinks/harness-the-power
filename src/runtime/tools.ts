import type { PermissionRules, ToolCategory } from '@mastra/core/agent-controller';
import {
    type BackgroundProcessExitMeta,
    WORKSPACE_TOOLS,
    type WorkspaceToolName,
    type WorkspaceToolsConfig,
} from '@mastra/core/workspace';
import { EXTERNAL_FILE_TOOL } from '../shared/external-file-tools.js';
import type { PermissionPreset } from '../shared/protocol.js';
import { REQUEST_AGENT_HANDOFF } from '../shared/handoff.js';
import { MCP_SKILL_TOOL } from '../shared/mcp-skills.js';
import type { ChannelSessionHooks } from './channel-session-hooks.js';

export const EXPLORER_SUBAGENT_ID = 'explore';
export const GENERIC_SUBAGENT_ID = 'generic';

/** Short names exposed to the model. Mastra's coding-agent base prompt refers to `view`, `find_files` and `search_content`. */
export const TOOL = {
    view: 'view',
    findFiles: 'find_files',
    searchContent: 'search_content',
    writeFile: 'write_file',
    editFile: 'edit_file',
    readExternalFile: EXTERNAL_FILE_TOOL.read,
    writeExternalFile: EXTERNAL_FILE_TOOL.write,
    editExternalFile: EXTERNAL_FILE_TOOL.edit,
    astEdit: 'ast_edit',
    deletePath: 'delete_path',
    fileInfo: 'file_info',
    mkdir: 'mkdir',
    applyPatch: 'apply_patch',
    executeCommand: 'execute_command',
    getProcessOutput: 'get_process_output',
    killProcess: 'kill_process',
    lspInspect: 'lsp_inspect',
    lspDiagnostics: 'lsp_diagnostics',
    writePlan: 'write_plan',
    skill: 'skill',
    skillRead: 'skill_read',
    skillSearch: 'skill_search',
    subagent: 'subagent',
    subagentModels: 'list_subagent_models',
    askUser: 'ask_user',
    submitPlan: 'submit_plan',
    taskWrite: 'task_write',
    taskUpdate: 'task_update',
    taskComplete: 'task_complete',
    taskCheck: 'task_check',
    taskCheckpoint: 'task_checkpoint',
    readMemory: 'read_memory',
    recall: 'recall',
    updateMemory: 'update_memory',
    codeMode: 'execute_typescript',
} as const;

interface ToolOptions {
    enabled?: boolean;
    name?: string;
    maxOutputTokens?: number;
}

// Pin Mastra's existing textual preview limit, rather than silently tightening it.
// The native command tool applies this per stream; view/search use it for the complete text result.
const OUTPUT_LIMITED_TOOLS = new Set<string>([
    TOOL.view,
    TOOL.searchContent,
    TOOL.executeCommand,
    TOOL.getProcessOutput,
]);
const WORKSPACE_PREVIEW_TOKENS = 2_000;

const RENAMES: Partial<Record<WorkspaceToolName, string>> = {
    [WORKSPACE_TOOLS.FILESYSTEM.READ_FILE]: TOOL.view,
    [WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE]: TOOL.writeFile,
    [WORKSPACE_TOOLS.FILESYSTEM.EDIT_FILE]: TOOL.editFile,
    [WORKSPACE_TOOLS.FILESYSTEM.AST_EDIT]: TOOL.astEdit,
    [WORKSPACE_TOOLS.FILESYSTEM.LIST_FILES]: TOOL.findFiles,
    [WORKSPACE_TOOLS.FILESYSTEM.DELETE]: TOOL.deletePath,
    [WORKSPACE_TOOLS.FILESYSTEM.FILE_STAT]: TOOL.fileInfo,
    [WORKSPACE_TOOLS.FILESYSTEM.MKDIR]: TOOL.mkdir,
    [WORKSPACE_TOOLS.FILESYSTEM.GREP]: TOOL.searchContent,
    [WORKSPACE_TOOLS.FILESYSTEM.APPLY_PATCH]: TOOL.applyPatch,
    [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: TOOL.executeCommand,
    [WORKSPACE_TOOLS.SANDBOX.GET_PROCESS_OUTPUT]: TOOL.getProcessOutput,
    [WORKSPACE_TOOLS.SANDBOX.KILL_PROCESS]: TOOL.killProcess,
    [WORKSPACE_TOOLS.LSP.LSP_INSPECT]: TOOL.lspInspect,
};

/** Copilot's built-in tool aliases, mapped onto the tools this harness exposes. `code` is this harness's own. */
export const TOOL_SETS: Partial<Record<string, readonly string[]>> = {
    read: [
        TOOL.view,
        TOOL.findFiles,
        TOOL.searchContent,
        TOOL.fileInfo,
        TOOL.lspInspect,
        TOOL.lspDiagnostics,
        TOOL.readExternalFile,
        TOOL.readMemory,
        TOOL.recall,
    ],
    search: [TOOL.searchContent, TOOL.findFiles],
    edit: [
        TOOL.writeFile,
        TOOL.editFile,
        TOOL.deletePath,
        TOOL.mkdir,
        TOOL.applyPatch,
        TOOL.updateMemory,
        TOOL.writeExternalFile,
        TOOL.editExternalFile,
    ],
    execute: [TOOL.executeCommand, TOOL.getProcessOutput, TOOL.killProcess],
    agent: [TOOL.subagent, TOOL.subagentModels],
    code: [TOOL.codeMode],
    todo: [TOOL.taskWrite, TOOL.taskUpdate, TOOL.taskComplete, TOOL.taskCheck, TOOL.taskCheckpoint],
};

// External file tools stay uncategorized so a category grant cannot approve them.
const CATEGORIES: Partial<Record<string, ToolCategory>> = {
    [TOOL.view]: 'read',
    [TOOL.findFiles]: 'read',
    [TOOL.searchContent]: 'read',
    [TOOL.fileInfo]: 'read',
    [TOOL.lspInspect]: 'read',
    [TOOL.lspDiagnostics]: 'read',
    [TOOL.writePlan]: 'other',
    [TOOL.skill]: 'read',
    [TOOL.skillRead]: 'read',
    [TOOL.skillSearch]: 'read',
    [MCP_SKILL_TOOL.discover]: 'read',
    [MCP_SKILL_TOOL.read]: 'read',
    [TOOL.writeFile]: 'edit',
    [TOOL.editFile]: 'edit',
    [TOOL.astEdit]: 'edit',
    [TOOL.deletePath]: 'edit',
    [TOOL.mkdir]: 'edit',
    [TOOL.applyPatch]: 'edit',
    [TOOL.executeCommand]: 'execute',
    [TOOL.getProcessOutput]: 'execute',
    [TOOL.killProcess]: 'execute',
    [TOOL.subagent]: 'other',
    [TOOL.subagentModels]: 'read',
    [TOOL.askUser]: 'other',
    [REQUEST_AGENT_HANDOFF]: 'other',
    [TOOL.submitPlan]: 'other',
    [TOOL.taskWrite]: 'other',
    [TOOL.taskUpdate]: 'other',
    [TOOL.taskComplete]: 'other',
    [TOOL.taskCheck]: 'other',
    [TOOL.taskCheckpoint]: 'other',
    [TOOL.readMemory]: 'read',
    [TOOL.recall]: 'read',
    [TOOL.updateMemory]: 'edit',
    [TOOL.codeMode]: 'read',
};

export function workspaceToolsConfig(
    backgroundProcessExited?: ChannelSessionHooks['backgroundProcessExited'],
): WorkspaceToolsConfig {
    const config: Record<string, ToolOptions> = {};

    for (const [canonical, name] of Object.entries(RENAMES) as [WorkspaceToolName, string][]) {
        config[canonical] = {
            ...config[canonical],
            name,
            ...(name === TOOL.executeCommand && backgroundProcessExited
                ? {
                      backgroundProcesses: {
                          onExit: ({ threadId, pid, exitCode }: BackgroundProcessExitMeta) =>
                              backgroundProcessExited({ threadId, pid, exitCode }),
                      },
                  }
                : {}),
            ...(OUTPUT_LIMITED_TOOLS.has(name) ? { maxOutputTokens: WORKSPACE_PREVIEW_TOKENS } : {}),
        };
    }

    return config;
}

/** Workspace tools that only read, for Ask and Plan modes. */
export const READ_ONLY_TOOLS: readonly string[] = [
    TOOL.view,
    TOOL.findFiles,
    TOOL.searchContent,
    TOOL.fileInfo,
    TOOL.lspInspect,
    TOOL.lspDiagnostics,
    TOOL.skill,
    TOOL.skillRead,
    TOOL.skillSearch,
    TOOL.askUser,
    TOOL.readMemory,
    TOOL.recall,
    TOOL.codeMode,
];

/**
 * The tools a Code Mode program may call, out of those the workspace provides: the reading tools and no other. The
 * program is confined to them, so it can do nothing that needs an approval. A mode's or an agent's own tool list may
 * narrow them further.
 */
export const CODE_MODE_TOOLS: readonly string[] = [
    TOOL.view,
    TOOL.findFiles,
    TOOL.searchContent,
    TOOL.fileInfo,
    TOOL.lspInspect,
    TOOL.lspDiagnostics,
];

/** Planning tools: read-only access, the one write Plan mode has (the plan file), plan submission and the task list. */
export const PLANNING_TOOLS: readonly string[] = [
    ...READ_ONLY_TOOLS,
    TOOL.writePlan,
    TOOL.submitPlan,
    TOOL.taskWrite,
    TOOL.taskUpdate,
    TOOL.taskComplete,
    TOOL.taskCheck,
    TOOL.taskCheckpoint,
];

/** Manual permissions: reading and editing are allowed, terminal commands and MCP tools are reviewed. */
export const MANUAL_PERMISSIONS: PermissionRules = {
    categories: { read: 'allow', other: 'allow', edit: 'allow', mcp: 'ask', execute: 'ask' },
    tools: {},
};

export const ALLOW_ALL_PERMISSIONS: PermissionRules = {
    categories: { read: 'allow', other: 'allow', edit: 'allow', mcp: 'allow', execute: 'allow' },
    tools: {},
};

export function permissionRulesFor(preset: PermissionPreset): PermissionRules {
    return structuredClone(preset === 'allow-all' ? ALLOW_ALL_PERMISSIONS : MANUAL_PERMISSIONS);
}

export function permissionPresetOf(rules: PermissionRules | undefined): PermissionPreset {
    const categories = rules?.categories ?? {};
    const asksForRiskyTools = categories.execute !== 'allow' || categories.mcp !== 'allow';

    return asksForRiskyTools ? 'manual' : 'allow-all';
}

/** Builds the category resolver for a controller; MCP tools are the ones the controller adds beyond its built-ins. */
export function createToolCategoryResolver(
    mcpToolNames: ReadonlySet<string>,
): (toolName: string) => ToolCategory | null {
    return (toolName) => {
        const category = CATEGORIES[toolName];

        if (category) {
            return category;
        }

        return mcpToolNames.has(toolName) ? 'mcp' : null;
    };
}

/**
 * Resolves the tool references a custom agent declares (`tools:` in its frontmatter) to exposed tool names.
 *
 * A reference is a Copilot built-in alias, a tool name, a whole MCP server (`server` or `server/*`), or one tool of
 * an MCP server (`server/tool`). Unknown references are ignored, as in Copilot. Returns `undefined` when the agent
 * gets every tool, which is what an absent list or a star means; an empty list, or one whose names all resolve to
 * nothing, gives the agent no tool.
 */
export function resolveToolRefs(
    refs: readonly string[] | undefined,
    available: ReadonlySet<string>,
    mcpToolNames: ReadonlySet<string>,
): string[] | undefined {
    if (!refs || refs.includes('*')) {
        return undefined;
    }

    const resolved = new Set<string>();
    const ofServer = (server: string): string[] => [...mcpToolNames].filter((name) => name.startsWith(`${server}_`));

    for (const rawRef of refs) {
        const ref = rawRef.trim();

        if (!ref || ref === '*') {
            continue;
        }

        const set = TOOL_SETS[ref];

        if (set) {
            for (const name of set) {
                resolved.add(name);
            }

            continue;
        }

        let server: string | undefined;

        if (ref.endsWith('/*')) {
            server = ref.slice(0, -2);
        } else if (!ref.includes('_') && !ref.includes('/')) {
            server = ref;
        }

        const serverTools = server ? ofServer(server) : [];

        if (serverTools.length > 0) {
            for (const name of serverTools) {
                resolved.add(name);
            }

            continue;
        }

        // One tool of an MCP server. Mastra exposes it as `server_tool`.
        const part = /^([\w.-]+)\/([\w.-]+)$/u.exec(ref);

        if (part && mcpToolNames.has(`${part[1]}_${part[2]}`)) {
            resolved.add(`${part[1]}_${part[2]}`);
            continue;
        }

        if (available.has(ref) || mcpToolNames.has(ref)) {
            resolved.add(ref);
        }
    }

    return [...resolved];
}
