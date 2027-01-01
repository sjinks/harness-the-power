import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { Customizations } from '../../shared/protocol.js';
import { agentRoots, discoverAgentsWithHooks } from './agents.js';
import { type InstructionSet, discoverInstructions, renderInstructionContext } from './instructions.js';

export type { InstructionSet, LoadedInstruction } from './instructions.js';
import { type HookConfig, type HookSet, allHooks, applyHookPreferences, discoverHooks } from './hooks.js';
import { discoverSkills, skillRoots } from './skills.js';
import { customizationToggle } from './preferences.js';
import { discoverModelRouters } from './model-routers.js';
import { type LoadedPersonality, discoverPersonalities } from './personalities.js';

export interface CustomizationSources {
    workspaceRoot?: string;
    dataDir?: string;
    copilotHome: string;
    home: string;
    disabled?: ReadonlySet<string>;
}

export interface CustomizationSnapshot {
    instructions: InstructionSet;
    skills: Customizations['skills'];
    agents: Customizations['agents'];
    personalities: LoadedPersonality[];
    modelRouters: Customizations['modelRouters'];
    modelRouterIssues: Customizations['modelRouterIssues'];
    /** Hooks of the Copilot hook files and of the settings files' `hooks` blocks. */
    hooks: HookSet;
    /** Hooks the custom agents declare in their front matter, by agent id. */
    agentHooks: Map<string, HookConfig[]>;
    /** Changes when discovered customizations or their watched file metadata change. */
    fingerprint: string;
}

function fingerprintOf(paths: string[]): string {
    const parts: string[] = [];

    for (const path of [...new Set(paths)].sort((a, b) => Number(a > b) - Number(a < b))) {
        try {
            const stats = statSync(path);
            parts.push(`${path}:${Math.trunc(stats.mtimeMs)}:${stats.size}`);
        } catch {
            parts.push(`${path}:missing`);
        }
    }

    return parts.join('|');
}

/** Parsed fields have a fixed order; legacy raw-entry IDs are preference keys, not hook behavior. */
function hookBehavior(hook: HookConfig): Omit<HookConfig, 'entryId' | 'toggleId'> {
    const behavior = { ...hook };
    delete behavior.entryId;
    delete behavior.toggleId;

    if (behavior.kind === 'http' && behavior.headers) {
        // HTTP header names are case-insensitive. A stable sort moves distinct
        // names without changing the order in which Fetch combines aliases.
        behavior.headers = Object.fromEntries(
            Object.entries(behavior.headers).sort(([left], [right]) => {
                const a = left.toLowerCase();
                const b = right.toLowerCase();

                return Number(a > b) - Number(a < b);
            }),
        );
    }

    return behavior;
}

/** Discovers instructions, skills, custom agents and hooks for a workspace from the Copilot, Claude and Codex locations. */
export function discoverCustomizations(sources: CustomizationSources): CustomizationSnapshot {
    const { workspaceRoot, copilotHome, home, dataDir, disabled = new Set<string>() } = sources;
    const instructions = discoverInstructions(sources);

    for (const file of instructions.files) {
        Object.assign(file, customizationToggle(disabled, 'instruction', file.path, file.name));
    }

    for (const activation of ['always', 'nested', 'matching', 'manual'] as const) {
        instructions[activation] = instructions[activation].filter((file) => !file.disabledByUser);
    }

    const skills = discoverSkills(skillRoots(workspaceRoot, copilotHome, home, dataDir));

    for (const skill of skills) {
        Object.assign(skill, customizationToggle(disabled, 'skill', skill.path));
    }

    const workspaceSkillNames = new Set(
        skills.filter((skill) => skill.scope === 'workspace' && !skill.disabledByUser).map((skill) => skill.name),
    );

    for (const skill of skills) {
        skill.shadowed = skill.scope === 'user' && workspaceSkillNames.has(skill.name);
    }

    const { agents, agentHooks, hookIssues } = discoverAgentsWithHooks(
        agentRoots(workspaceRoot, copilotHome, home, dataDir),
    );

    for (const agent of agents) {
        Object.assign(agent, customizationToggle(disabled, 'agent', agent.path));
    }

    const hooks = discoverHooks({ workspaceRoot, copilotHome, dataDir });
    const routers = discoverModelRouters({ home, copilotHome });
    const personalities = discoverPersonalities(workspaceRoot, dataDir);
    applyHookPreferences(allHooks(hooks, [...agentHooks.values()].flat()), disabled);
    // A rejected map of an agent's hooks is a problem of a file; a dropped entry is reported as such.
    hooks.errors.push(...hookIssues.filter((issue) => issue.event === undefined));
    hooks.dropped.push(...hookIssues.filter((issue) => issue.event !== undefined));
    const fingerprint = fingerprintOf([
        ...instructions.files.map((file) => file.path),
        ...skills.map((skill) => join(skill.path, 'SKILL.md')),
        ...agents.map((agent) => agent.path),
        ...hooks.dirs,
        ...routers.files,
        ...routers.dirs,
    ]);
    // Inline hook settings also contain unrelated preferences. Fingerprint the
    // parsed hooks and diagnostics rather than the containing files' metadata:
    // a settings rewrite must not dispose an otherwise unchanged sandbox.
    // Preserve effective disablement, execution order and matcherText (RegExp
    // itself is not JSON). Keep command environment iteration order, which
    // spawned programs can observe, and same-name HTTP header order. Do not
    // migrate legacy preference IDs.

    const hookFingerprint = createHash('sha256')
        .update(
            JSON.stringify([
                hooks.always.map(hookBehavior),
                hooks.workspace.map(hookBehavior),
                hooks.disabled.map(({ hook, by }) => ({ hook: hookBehavior(hook), by })),
                [...agentHooks].map(([agentId, entries]) => [agentId, entries.map(hookBehavior)]),
                hooks.allDisabled,
                hooks.errors,
                hooks.dropped,
            ]),
        )
        .digest('hex');
    const preferences = [...instructions.files, ...skills, ...agents]
        .filter((item) => item.disabledByUser)
        .map((item) => item.toggleId);

    return {
        instructions,
        skills,
        agents,
        personalities,
        hooks,
        agentHooks,
        modelRouters: routers.routers,
        modelRouterIssues: routers.diagnostics,
        fingerprint: JSON.stringify([
            fingerprint,
            preferences,
            hookFingerprint,
            createHash('sha256').update(JSON.stringify(personalities)).digest('hex'),
        ]),
    };
}

export { renderInstructionContext };
