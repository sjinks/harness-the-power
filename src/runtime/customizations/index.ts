import { statSync } from 'node:fs';
import type { Customizations } from '../../shared/protocol.js';
import { agentRoots, discoverAgentsWithHooks } from './agents.js';
import { type InstructionSet, discoverInstructions, renderInstructionContext } from './instructions.js';
export type { InstructionSet, LoadedInstruction } from './instructions.js';
import { type HookConfig, type HookSet, discoverHooks } from './hooks.js';
import { discoverSkills, skillRoots } from './skills.js';

export interface CustomizationSources {
    workspaceRoot?: string;
    copilotHome: string;
    home: string;
}

export interface CustomizationSnapshot {
    instructions: InstructionSet;
    skills: Customizations['skills'];
    agents: Customizations['agents'];
    /** Hooks of the Copilot hook files and of the settings files' `hooks` blocks. */
    hooks: HookSet;
    /** Hooks the custom agents declare in their front matter, by agent id. */
    agentHooks: Map<string, HookConfig[]>;
    /** Changes whenever a customization file is added, removed or edited. */
    fingerprint: string;
}

function fingerprintOf(paths: string[]): string {
    const parts: string[] = [];
    for (const path of [...new Set(paths)].sort()) {
        try {
            const stats = statSync(path);
            parts.push(`${path}:${Math.trunc(stats.mtimeMs)}:${stats.size}`);
        } catch {
            parts.push(`${path}:missing`);
        }
    }
    return parts.join('|');
}

/** Discovers instructions, skills, custom agents and hooks for a workspace from the Copilot, Claude and Codex locations. */
export function discoverCustomizations(sources: CustomizationSources): CustomizationSnapshot {
    const { workspaceRoot, copilotHome, home } = sources;
    const instructions = discoverInstructions({ workspaceRoot, copilotHome, home });
    const skills = discoverSkills(skillRoots(workspaceRoot, copilotHome, home));
    const workspaceSkillNames = new Set(
        skills.filter((skill) => skill.scope === 'workspace').map((skill) => skill.name),
    );
    for (const skill of skills) {
        skill.shadowed = skill.scope === 'user' && workspaceSkillNames.has(skill.name);
    }
    const { agents, agentHooks, hookIssues } = discoverAgentsWithHooks(agentRoots(workspaceRoot, copilotHome, home));
    const hooks = discoverHooks({ workspaceRoot, copilotHome });
    // A rejected map of an agent's hooks is a problem of a file; a dropped entry is reported as such.
    hooks.errors.push(...hookIssues.filter((issue) => issue.event === undefined));
    hooks.dropped.push(...hookIssues.filter((issue) => issue.event !== undefined));
    const fingerprint = fingerprintOf([
        ...instructions.files.map((file) => file.path),
        ...skills.map((skill) => skill.path),
        ...agents.map((agent) => agent.path),
        ...hooks.files,
        ...hooks.dirs,
    ]);
    return { instructions, skills, agents, hooks, agentHooks, fingerprint };
}

export { renderInstructionContext };
