import { statSync } from 'node:fs';
import type { Customizations } from '../../shared/protocol.js';
import { agentRoots, discoverAgents } from './agents.js';
import { type InstructionSet, discoverInstructions, renderInstructionContext } from './instructions.js';
export type { InstructionSet, LoadedInstruction } from './instructions.js';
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

/** Discovers instructions, skills and custom agents for a workspace from the Copilot, Claude and Codex locations. */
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
    const agents = discoverAgents(agentRoots(workspaceRoot, copilotHome, home));
    const fingerprint = fingerprintOf([
        ...instructions.files.map((file) => file.path),
        ...skills.map((skill) => skill.path),
        ...agents.map((agent) => agent.path),
    ]);
    return { instructions, skills, agents, fingerprint };
}

export { renderInstructionContext };
