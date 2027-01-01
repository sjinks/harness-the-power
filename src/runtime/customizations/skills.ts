import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { validateSkillContent } from '@mastra/core/skills';
import type { CustomizationScope, SkillInfo } from '../../shared/protocol.js';
import { asArgumentHint, asBoolean, asString, parseFrontmatter } from './frontmatter.js';

/** Skill folders each harness reads. Copilot: `.github/skills` + `~/.copilot/skills`; Claude: `.claude/skills` + `~/.claude/skills`; Codex: `.agents/skills` + `~/.agents/skills`. */
export const WORKSPACE_SKILL_DIRS = ['.htp/skills', '.github/skills', '.claude/skills', '.agents/skills'] as const;

export interface CustomizationRoot {
    scope: CustomizationScope;
    dir: string;
    /** Path as shown to the user: relative to the workspace, or with `~` for user folders. */
    label: string;
}

export function isDirectory(path: string): boolean {
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}

/** Labels an absolute path under the user's home folder as `~/...`. */
export function displayPath(path: string, home: string): string {
    if (path === home) {
        return '~';
    }

    if (path.startsWith(`${home}/`)) {
        return `~/${path.slice(home.length + 1)}`;
    }

    return path;
}

export function skillRoots(
    workspaceRoot: string | undefined,
    copilotHome: string,
    home: string,
    dataDir?: string,
): CustomizationRoot[] {
    const roots: CustomizationRoot[] = [];

    for (const dir of WORKSPACE_SKILL_DIRS) {
        roots.push({ scope: 'workspace', dir: join(workspaceRoot ?? '', dir), label: dir });
    }

    const userDirs = [join(copilotHome, 'skills'), join(home, '.claude', 'skills'), join(home, '.agents', 'skills')];

    if (dataDir) {
        userDirs.unshift(join(dataDir, 'skills'));
    }

    for (const dir of userDirs) {
        roots.push({ scope: 'user', dir, label: displayPath(dir, home) });
    }

    return workspaceRoot ? roots : roots.filter((root) => root.scope === 'user');
}

function loadSkill(root: CustomizationRoot, dir: string): SkillInfo {
    // Follow symlinks (common for skills shared between agents) so the agent reads the real directory.
    const realDir = realpathSync(dir);
    const skillFile = join(realDir, 'SKILL.md');
    const name = basename(dir);
    const info: SkillInfo = {
        name,
        description: '',
        path: realDir,
        relativePath: `${root.label}/${name}`,
        scope: root.scope,
        userInvocable: true,
        disableModelInvocation: false,
    };
    let text: string;

    try {
        text = readFileSync(skillFile, 'utf8');
    } catch (error) {
        return { ...info, error: `Cannot read SKILL.md: ${error instanceof Error ? error.message : String(error)}` };
    }

    const { data, content, error } = parseFrontmatter(text);

    if (error) {
        return { ...info, error: `Invalid frontmatter: ${error}` };
    }

    const validation = validateSkillContent({ content: text, directoryName: info.name });
    info.name = asString(data.name) ?? info.name;
    info.description = asString(data.description) ?? '';
    info.argumentHint = asArgumentHint(data['argument-hint']);
    info.userInvocable = asBoolean(data['user-invocable']) ?? true;
    info.disableModelInvocation = asBoolean(data['disable-model-invocation']) ?? false;

    if (!validation.valid) {
        info.error = validation.errors.join('; ');
    } else if (content.trim().length === 0) {
        info.error = 'SKILL.md has no instructions';
    }

    return info;
}

/** Finds every `SKILL.md` directory under the given roots. Read errors surface on the entry instead of aborting the scan. */
export function discoverSkills(roots: CustomizationRoot[]): SkillInfo[] {
    const skills: SkillInfo[] = [];
    const seen = new Set<string>();

    for (const root of roots) {
        if (!isDirectory(root.dir)) {
            continue;
        }

        for (const entry of readdirSync(root.dir, { withFileTypes: true }).sort((a, b) =>
            a.name.localeCompare(b.name),
        )) {
            if (entry.isFile() || entry.name.startsWith('.')) {
                continue;
            }

            const dir = join(root.dir, entry.name);

            if (!existsSync(join(dir, 'SKILL.md'))) {
                continue;
            }

            const skill = loadSkill(root, dir);

            if (seen.has(skill.path)) {
                continue;
            }

            seen.add(skill.path);
            skills.push(skill);
        }
    }

    return skills;
}
