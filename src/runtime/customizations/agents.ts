import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { AgentHandoff, AgentInfo, HookIssue } from '../../shared/protocol.js';
import { asArgumentHint, asBoolean, asString, asStringList, parseFrontmatter } from './frontmatter.js';
import { type HookConfig, parseAgentHooks } from './hooks.js';
import { type CustomizationRoot, displayPath, isDirectory } from './skills.js';

export const WORKSPACE_AGENT_DIRS = ['.htp/agents', '.github/agents', '.claude/agents', '.agents/agents'] as const;

/**
 * The names an agent file may use for a built-in tool, by the alias Copilot documents for it. Copilot's aliases are
 * case insensitive in either format; Claude Code's names for the same tools are among them.
 */
const TOOL_ALIASES: Record<string, string> = {
    // execute
    execute: 'execute',
    shell: 'execute',
    bash: 'execute',
    bashoutput: 'execute',
    killshell: 'execute',
    powershell: 'execute',
    // read
    read: 'read',
    notebookread: 'read',
    // edit
    edit: 'edit',
    multiedit: 'edit',
    write: 'edit',
    notebookedit: 'edit',
    // search
    search: 'search',
    grep: 'search',
    glob: 'search',
    // agent
    agent: 'agent',
    'custom-agent': 'agent',
    task: 'agent',
    // web: Copilot documents the alias; this harness has no web tool, so it names nothing here
    web: 'web',
    webfetch: 'web',
    websearch: 'web',
    // the task list
    todo: 'todo',
    todowrite: 'todo',
    // skills: a Claude name for the tools Copilot reaches through `skill`
    skill: 'skill',
};

/** Every name that stands for the agent tool, which is what lets an agent start another. */
const AGENT_TOOL_ALIASES: ReadonlySet<string> = new Set(['agent', 'custom-agent', 'task']);

/** A list of names in a front matter. `undefined` when the property is absent; `[]` when it is there but empty. */
function nameList(value: unknown): string[] | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }

    let items;

    if (Array.isArray(value)) {
        items = value;
    } else if (typeof value === 'string') {
        items = value.split(',');
    } else {
        items = [];
    }

    return items.map((item) => (typeof item === 'string' ? item.trim() : '')).filter((item) => item.length > 0);
}

/**
 * One tool reference as written. `Agent(reviewer)` and `agent(reviewer, verifier)` are the agent tool with a list of
 * the agents it may start.
 */
interface ToolReference {
    /** The name the resolver knows, or the name as written when it is no built-in alias. */
    alias: string;
    /** Of the agent tool: the agents it names. */
    subagents?: string[];
}

function parseToolRef(raw: string): ToolReference {
    const listed = /^([a-zA-Z0-9_-]+)\s*\((.*)\)$/su.exec(raw.trim());
    const written = (listed ? listed[1] : raw).trim().toLowerCase();
    const alias = TOOL_ALIASES[written] ?? written;

    if (AGENT_TOOL_ALIASES.has(alias) && listed) {
        const subagents = nameList(listed[2]) ?? [];

        return subagents.length > 0 ? { alias, subagents } : { alias };
    }

    return { alias };
}

/** What the `tools` and `disallowedTools` of a front matter allow, read apart from where they are used. */
export interface AgentTools {
    /**
     * The tool references allowed, as the resolver knows them. `undefined` when `tools` is absent, which means every
     * tool; `[]` when it is empty, which means none.
     */
    tools?: string[];
    /** The agents the agent tool may start, when `Agent(type)` names them; else any agent may be started. */
    allowedSubagents?: string[];
    /** The tool references taken away from those allowed. */
    disallowedTools?: string[];
}

function readAgentTools(data: Record<string, unknown>): AgentTools {
    const result: AgentTools = {};
    const written = nameList(data.tools);

    if (written !== undefined) {
        const parsed = written.map(parseToolRef);
        result.tools = parsed.map((ref) => ref.alias);
        const named = new Set(parsed.flatMap((ref) => ref.subagents ?? []));

        if (named.size > 0) {
            result.allowedSubagents = [...named];
        }
    }

    const denied = nameList(data['disallowed-tools'] ?? data.disallowedTools);

    if (denied !== undefined) {
        result.disallowedTools = denied.map((ref) => parseToolRef(ref).alias);
    }

    return result;
}

/** True when the agent tool is among the tools a front matter allows and not among those it takes away. */
function allowsAgentTool(tools: AgentTools): boolean {
    if (tools.disallowedTools?.some((alias) => AGENT_TOOL_ALIASES.has(alias))) {
        return false;
    }

    if (tools.tools === undefined || tools.tools.includes('*')) {
        return true;
    }

    return tools.tools.some((alias) => AGENT_TOOL_ALIASES.has(alias));
}

export function agentRoots(
    workspaceRoot: string | undefined,
    copilotHome: string,
    home: string,
    dataDir?: string,
): CustomizationRoot[] {
    const roots: CustomizationRoot[] = [];

    for (const dir of WORKSPACE_AGENT_DIRS) {
        roots.push({ scope: 'workspace', dir: join(workspaceRoot ?? '', dir), label: dir });
    }

    const userDirs = [join(copilotHome, 'agents'), join(home, '.claude', 'agents')];

    if (dataDir) {
        userDirs.unshift(join(dataDir, 'agents'));
    }

    for (const dir of userDirs) {
        roots.push({ scope: 'user', dir, label: displayPath(dir, home) });
    }

    return workspaceRoot ? roots : roots.filter((root) => root.scope === 'user');
}

export function agentId(name: string): string {
    return `agent:${name.toLowerCase().replace(/[^a-z0-9_-]+/gu, '-')}`;
}

/** An agent file as it was read: what the Customizations view lists, and the hooks its front matter declares. */
interface LoadedAgent {
    info: AgentInfo;
    hooks: HookConfig[];
    issues: HookIssue[];
}

function readHandoffs(value: unknown): AgentHandoff[] | undefined {
    if (!Array.isArray(value)) {
        return undefined;
    }

    const handoffs: AgentHandoff[] = [];

    for (const entry of value as unknown[]) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            continue;
        }

        const { label, agent, prompt, send, model } = entry as Record<string, unknown>;

        if (
            typeof label !== 'string' ||
            !label.trim() ||
            typeof agent !== 'string' ||
            !agent.trim() ||
            typeof prompt !== 'string' ||
            !prompt.trim() ||
            (send !== undefined && typeof send !== 'boolean') ||
            (model !== undefined && (typeof model !== 'string' || !model.trim()))
        ) {
            continue;
        }

        handoffs.push({
            label: label.trim(),
            agent: agent.trim(),
            prompt: prompt.trim(),
            send: send === true,
            ...(typeof model === 'string' ? { model: model.trim() } : {}),
        });
    }

    return handoffs.length > 0 ? handoffs : undefined;
}

function loadAgent(root: CustomizationRoot, file: string): LoadedAgent {
    const name = basename(file)
        .replace(/\.agent\.md$/iu, '')
        .replace(/\.md$/iu, '');
    const info: AgentInfo = {
        id: agentId(name),
        name,
        description: '',
        path: file,
        relativePath: `${root.label}/${basename(file)}`,
        scope: root.scope,
        userInvocable: true,
        disableModelInvocation: false,
        canDelegate: false,
    };
    const failed = (error: string): LoadedAgent => ({ info: { ...info, error }, hooks: [], issues: [] });
    let text: string;

    try {
        text = readFileSync(file, 'utf8');
    } catch (error) {
        return failed(`Cannot read agent file: ${error instanceof Error ? error.message : String(error)}`);
    }

    const { data, content, error } = parseFrontmatter(text);

    if (error) {
        return failed(`Invalid frontmatter: ${error}`);
    }

    info.name = asString(data.name) ?? name;
    info.id = agentId(info.name);
    info.description = asString(data.description) ?? '';
    info.model = asStringList(data.model);
    info.reasoningEffort = asString(data['reasoning-effort']);
    info.skills = asStringList(data.skills);
    info.handoffs = readHandoffs(data.handoffs);
    info.argumentHint = asArgumentHint(data['argument-hint']);
    info.userInvocable = asBoolean(data['user-invocable']) ?? true;
    info.disableModelInvocation = asBoolean(data['disable-model-invocation']) ?? false;
    const tools = readAgentTools(data);
    info.tools = tools.tools;
    info.disallowedTools = tools.disallowedTools;
    info.allowedSubagents = tools.allowedSubagents;
    info.canDelegate = allowsAgentTool(tools);
    const parsedHooks = parseAgentHooks(data, {
        id: info.id,
        name: info.name,
        scope: root.scope,
        sourceFile: file,
    });

    if (parsedHooks.hooks.length > 0) {
        info.hooks = [...new Set(parsedHooks.hooks.map((hook) => hook.event))];
    }

    if (content.trim().length === 0) {
        info.error = 'Agent file has no instructions';
    } else if (!info.description) {
        info.error = 'Agent file has no description';
    }

    return { info, hooks: parsedHooks.hooks, issues: parsedHooks.issues };
}

export interface DiscoveredAgents {
    agents: AgentInfo[];
    /** Hooks the agents declare in their front matter, by agent id. */
    agentHooks: Map<string, HookConfig[]>;
    /** What was wrong with those hooks. */
    hookIssues: HookIssue[];
}

/** Finds custom agent definition files. When two agents share a name, the workspace one wins, as in Copilot. */
export function discoverAgentsWithHooks(roots: CustomizationRoot[]): DiscoveredAgents {
    const result: DiscoveredAgents = { agents: [], agentHooks: new Map(), hookIssues: [] };
    const seen = new Set<string>();

    for (const root of roots) {
        if (!isDirectory(root.dir)) {
            continue;
        }

        for (const file of readdirSync(root.dir).sort((a, b) => Number(a > b) - Number(a < b))) {
            if (!/\.(agent\.md|md)$/iu.test(file)) {
                continue;
            }

            const loaded = loadAgent(root, join(root.dir, file));

            // The first file that names an agent wins, so what a later file with the same name declares is not its own.
            if (seen.has(loaded.info.id)) {
                continue;
            }

            seen.add(loaded.info.id);
            result.agents.push(loaded.info);
            result.hookIssues.push(...loaded.issues);

            if (loaded.hooks.length > 0) {
                result.agentHooks.set(loaded.info.id, loaded.hooks);
            }
        }
    }

    return result;
}

export function discoverAgents(roots: CustomizationRoot[]): AgentInfo[] {
    return discoverAgentsWithHooks(roots).agents;
}

export function readAgentInstructions(agent: AgentInfo): string | undefined {
    if (!existsSync(agent.path)) {
        return undefined;
    }

    try {
        return parseFrontmatter(readFileSync(agent.path, 'utf8')).content;
    } catch {
        return undefined;
    }
}
