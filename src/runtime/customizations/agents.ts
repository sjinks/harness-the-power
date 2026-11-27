import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { AgentInfo, HookIssue } from '../../shared/protocol.js';
import { asArgumentHint, asBoolean, asString, asStringList, parseFrontmatter } from './frontmatter.js';
import { type HookConfig, parseAgentHooks } from './hooks.js';
import { type CustomizationRoot, displayPath, isDirectory } from './skills.js';

export const WORKSPACE_AGENT_DIRS = ['.github/agents', '.claude/agents'] as const;

/** Tool names from Claude-format agent files, mapped to Copilot's built-in tool aliases. */
const CLAUDE_TOOL_ALIASES: Record<string, string> = {
    read: 'read',
    grep: 'search',
    glob: 'search',
    edit: 'edit',
    multiedit: 'edit',
    write: 'edit',
    notebookedit: 'edit',
    bash: 'execute',
    bashoutput: 'execute',
    killshell: 'execute',
    task: 'agent',
    agent: 'agent',
    todowrite: 'todo',
    skill: 'skill',
};

export function agentRoots(workspaceRoot: string | undefined, copilotHome: string, home: string): CustomizationRoot[] {
    const roots: CustomizationRoot[] = [];
    for (const dir of WORKSPACE_AGENT_DIRS) {
        roots.push({ scope: 'workspace', dir: join(workspaceRoot ?? '', dir), label: dir });
    }
    const userDirs = [join(copilotHome, 'agents'), join(home, '.claude', 'agents')];
    for (const dir of userDirs) {
        roots.push({ scope: 'user', dir, label: displayPath(dir, home) });
    }
    return workspaceRoot ? roots : roots.filter((root) => root.scope === 'user');
}

export function agentId(name: string): string {
    return `agent:${name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-')}`;
}

/** An agent file as it was read: what the Customizations view lists, and the hooks its front matter declares. */
interface LoadedAgent {
    info: AgentInfo;
    hooks: HookConfig[];
    issues: HookIssue[];
}

function loadAgent(root: CustomizationRoot, file: string): LoadedAgent {
    const name = basename(file)
        .replace(/\.agent\.md$/i, '')
        .replace(/\.md$/i, '');
    const info: AgentInfo = {
        id: agentId(name),
        name,
        description: '',
        path: file,
        relativePath: `${root.label}/${basename(file)}`,
        scope: root.scope,
        userInvocable: true,
        disableModelInvocation: false,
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
    info.argumentHint = asArgumentHint(data['argument-hint']);
    info.userInvocable = asBoolean(data['user-invocable']) ?? true;
    info.disableModelInvocation = asBoolean(data['disable-model-invocation']) ?? false;
    info.tools = normalizeToolRefs(asStringList(data.tools), root.label === '.claude/agents');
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

function normalizeToolRefs(refs: string[] | undefined, claudeFormat: boolean): string[] | undefined {
    if (!refs) {
        return undefined;
    }
    return refs.map((ref) => {
        const lowered = ref.toLowerCase();
        if (claudeFormat && CLAUDE_TOOL_ALIASES[lowered]) {
            return CLAUDE_TOOL_ALIASES[lowered];
        }
        return ref;
    });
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
        for (const file of readdirSync(root.dir).sort()) {
            if (!/\.(agent\.md|md)$/i.test(file)) {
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
