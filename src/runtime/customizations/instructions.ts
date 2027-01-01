import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import type { CustomizationScope, InstructionFileInfo, InstructionKind } from '../../shared/protocol.js';
import { asString, asStringList, parseFrontmatter } from './frontmatter.js';
import { displayPath, isDirectory } from './skills.js';

export interface LoadedInstruction extends InstructionFileInfo {
    content: string;
}

export interface InstructionSet {
    files: LoadedInstruction[];
    /** Included in every request: user guidance first, then workspace guidance. */
    always: LoadedInstruction[];
    /** `AGENTS.md`-style files below the workspace root; Mastra's AgentsMDInjector loads them when the agent touches their directory. */
    nested: LoadedInstruction[];
    /** `applyTo` / `paths` scoped files, loaded when the agent works with matching files. */
    matching: LoadedInstruction[];
    /** Available, but loaded only when the user or the agent asks for them. */
    manual: LoadedInstruction[];
}

export interface InstructionSources {
    workspaceRoot?: string;
    dataDir?: string;
    copilotHome: string;
    home: string;
}

/** Directory names that are never scanned for nested instruction files. */
const SKIPPED_DIRS = new Set([
    '.git',
    'node_modules',
    'dist',
    'build',
    'out',
    'coverage',
    'target',
    'vendor',
    '.venv',
    'venv',
    '__pycache__',
    '.cache',
    '.next',
    '.nuxt',
    '.turbo',
    '.pytest_cache',
    '.mypy_cache',
    '.tox',
]);

const MAX_SCAN_DEPTH = 12;

/** Agent instruction files Copilot recognises at a repository root, highest precedence first. */
const ROOT_AGENT_FILES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', join('.claude', 'CLAUDE.md')];

/** Files Mastra's `AgentsMDInjector` loads from subdirectories on demand, highest precedence first. */
const NESTED_AGENT_FILES = ['AGENTS.md', 'CLAUDE.md', 'CONTEXT.md'];

function toPosix(path: string): string {
    return path.split(sep).join('/');
}

function readText(path: string): string | undefined {
    try {
        return readFileSync(path, 'utf8');
    } catch {
        return undefined;
    }
}

function labelFor(path: string, workspaceRoot: string | undefined, home: string): string {
    if (workspaceRoot && (path === workspaceRoot || path.startsWith(`${workspaceRoot}${sep}`))) {
        return toPosix(relative(workspaceRoot, path)) || '.';
    }

    return displayPath(path, home);
}

function loadFile(
    path: string,
    fields: Omit<InstructionFileInfo, 'path' | 'relativePath'> & { content: string },
    sources: InstructionSources,
): LoadedInstruction | undefined {
    const content = fields.content.trim();

    if (!content && !fields.error) {
        return undefined;
    }

    return {
        ...fields,
        content,
        path,
        relativePath: labelFor(path, sources.workspaceRoot, sources.home),
    };
}

function loadInstructionFile(
    path: string,
    scope: CustomizationScope,
    kind: InstructionKind,
    sources: InstructionSources,
): LoadedInstruction | undefined {
    const text = readText(path);

    if (text === undefined) {
        return undefined;
    }

    const { data, content, error } = parseFrontmatter(text);
    const globs = kind === 'claude-rule' ? asStringList(data.paths) : asStringList(data.applyTo);
    const description = asString(data.description);
    const name = asString(data.name) ?? basename(path).replace(/\.md$/iu, '');

    // An `excludeAgent` frontmatter key opts a file out for the named agent; honour it for a generic agent too.
    if (asStringList(data.excludeAgent)?.length) {
        return undefined;
    }

    let activation: 'matching' | 'always' | 'manual';

    if (globs) {
        activation = 'matching';
    } else if (kind === 'claude-rule' || !description) {
        activation = 'always';
    } else {
        activation = 'manual';
    }

    return loadFile(
        path,
        { scope, kind, name, description, applyTo: globs, activation, precedence: 0, error, content },
        sources,
    );
}

/** Finds `AGENTS.md`-style files below a directory. The first matching name in a directory wins, as in Copilot CLI. */
function findNestedAgentInstructions(root: string): string[] {
    const found: string[] = [];
    const walk = (dir: string, depth: number): void => {
        if (depth > MAX_SCAN_DEPTH || !isDirectory(dir)) {
            return;
        }

        let entries: string[];

        try {
            entries = readdirSync(dir);
        } catch {
            return;
        }

        for (const name of NESTED_AGENT_FILES) {
            if (entries.includes(name)) {
                found.push(join(dir, name));
                break;
            }
        }

        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (!entry.isDirectory() || SKIPPED_DIRS.has(entry.name)) {
                continue;
            }

            walk(join(dir, entry.name), depth + 1);
        }
    };

    walk(root, 0);

    return found;
}

function collectMarkdownFiles(dir: string, filter: (name: string) => boolean): string[] {
    const found: string[] = [];
    const walk = (current: string, depth: number): void => {
        if (depth > MAX_SCAN_DEPTH || !isDirectory(current)) {
            return;
        }

        for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) =>
            a.name.localeCompare(b.name),
        )) {
            const path = join(current, entry.name);

            if (entry.isDirectory()) {
                if (!SKIPPED_DIRS.has(entry.name)) {
                    walk(path, depth + 1);
                }
            } else if (entry.isFile() && filter(entry.name)) {
                found.push(path);
            }
        }
    };

    walk(dir, 0);

    return found;
}

/** Reads the legacy `copilot-instructions.yml` layout: `instructions: [{ text, files? }]`. */
function loadLegacyCopilotInstructions(
    ymlPath: string,
    scope: CustomizationScope,
    sources: InstructionSources,
): LoadedInstruction[] {
    const text = readText(ymlPath);

    if (text === undefined) {
        return [];
    }

    let document: unknown;

    try {
        document = loadYaml(text);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const failed = loadFile(
            ymlPath,
            {
                scope,
                kind: 'copilot-instructions',
                name: 'copilot-instructions.yml',
                activation: 'always',
                precedence: 0,
                content: '',
                error: `Invalid YAML: ${message}`,
            },
            sources,
        );

        return failed ? [failed] : [];
    }

    const instructions =
        document && typeof document === 'object' ? (document as { instructions?: unknown }).instructions : undefined;
    const entries = Array.isArray(instructions) ? instructions : [];
    const general: string[] = [];
    const scoped: { globs: string[]; text: string }[] = [];

    for (const entry of entries) {
        const row = entry && typeof entry === 'object' ? (entry as { text?: unknown; files?: unknown }) : undefined;
        const text = asString(row?.text);

        if (!text) {
            continue;
        }

        const globs = asStringList(row?.files);

        if (globs) {
            scoped.push({ globs, text });
        } else {
            general.push(`- ${text}`);
        }
    }

    const loaded: LoadedInstruction[] = [];
    const add = (fields: Omit<InstructionFileInfo, 'path' | 'relativePath'> & { content: string }): void => {
        const file = loadFile(ymlPath, fields, sources);

        if (file) {
            loaded.push(file);
        }
    };

    if (general.length > 0) {
        add({
            scope,
            kind: 'copilot-instructions',
            name: 'copilot-instructions.yml',
            activation: 'always',
            precedence: 0,
            content: general.join('\n'),
        });
    }

    scoped.forEach((entry, index) => {
        add({
            scope,
            kind: 'instructions',
            name: `copilot-instructions.yml #${index + 1}`,
            activation: 'matching',
            applyTo: entry.globs,
            precedence: 0,
            content: entry.text,
        });
    });

    return loaded;
}

/** Discovers every instruction file that applies to a workspace, with enough detail to show where each one came from. */
export function discoverInstructions(sources: InstructionSources): InstructionSet {
    const files: LoadedInstruction[] = [];
    const { copilotHome, home, workspaceRoot, dataDir } = sources;
    const userFiles: [string, InstructionKind][] = [
        [join(copilotHome, 'copilot-instructions.md'), 'copilot-instructions'],
        [join(copilotHome, 'AGENTS.md'), 'agents-md'],
        [join(home, '.claude', 'CLAUDE.md'), 'claude-md'],
    ];

    for (const [path, kind] of userFiles) {
        const loaded = loadInstructionFile(path, 'user', kind, sources);

        if (loaded) {
            files.push(loaded);
        }
    }

    if (!existsSync(join(copilotHome, 'copilot-instructions.md'))) {
        files.push(...loadLegacyCopilotInstructions(join(copilotHome, 'copilot-instructions.yml'), 'user', sources));
    }

    for (const path of collectMarkdownFiles(join(copilotHome, 'instructions'), (name) =>
        name.endsWith('.instructions.md'),
    )) {
        const loaded = loadInstructionFile(path, 'user', 'instructions', sources);

        if (loaded) {
            files.push(loaded);
        }
    }

    for (const path of collectMarkdownFiles(join(home, '.claude', 'rules'), (name) => name.endsWith('.md'))) {
        const loaded = loadInstructionFile(path, 'user', 'claude-rule', sources);

        if (loaded) {
            files.push(loaded);
        }
    }

    if (dataDir && dataDir !== copilotHome) {
        const rootInstructions = loadInstructionFile(join(dataDir, 'AGENTS.md'), 'user', 'agents-md', sources);

        if (rootInstructions) {
            files.push(rootInstructions);
        }

        for (const path of collectMarkdownFiles(join(dataDir, 'instructions'), (name) =>
            name.endsWith('.instructions.md'),
        )) {
            const loaded = loadInstructionFile(path, 'user', 'instructions', sources);

            if (loaded) {
                files.push(loaded);
            }
        }
    }

    if (workspaceRoot) {
        const workspaceFiles: [string, InstructionKind][] = [
            [join(workspaceRoot, '.github', 'copilot-instructions.md'), 'copilot-instructions'],
            [join(workspaceRoot, '.github', 'AGENTS.md'), 'agents-md'],
        ];
        // Copilot reads one agent instruction file per directory: AGENTS.md wins over CLAUDE.md, which wins over GEMINI.md.
        const rootAgentFile = ROOT_AGENT_FILES.find((name) => existsSync(join(workspaceRoot, name)));

        for (const [path, kind] of workspaceFiles) {
            const loaded = loadInstructionFile(path, 'workspace', kind, sources);

            if (loaded) {
                files.push(loaded);
            }
        }

        if (rootAgentFile) {
            const loaded = loadInstructionFile(join(workspaceRoot, rootAgentFile), 'workspace', 'agents-md', sources);

            if (loaded) {
                files.push(loaded);
            }
        }

        if (!existsSync(join(workspaceRoot, '.github', 'copilot-instructions.md'))) {
            files.push(
                ...loadLegacyCopilotInstructions(
                    join(workspaceRoot, '.github', 'copilot-instructions.yml'),
                    'workspace',
                    sources,
                ),
            );
        }

        for (const path of collectMarkdownFiles(join(workspaceRoot, '.github', 'instructions'), (name) =>
            name.endsWith('.instructions.md'),
        )) {
            const loaded = loadInstructionFile(path, 'workspace', 'instructions', sources);

            if (loaded) {
                files.push(loaded);
            }
        }

        for (const path of collectMarkdownFiles(join(workspaceRoot, '.claude', 'rules'), (name) =>
            name.endsWith('.md'),
        )) {
            const loaded = loadInstructionFile(path, 'workspace', 'claude-rule', sources);

            if (loaded) {
                files.push(loaded);
            }
        }

        for (const path of collectMarkdownFiles(join(workspaceRoot, '.htp', 'instructions'), (name) =>
            name.endsWith('.instructions.md'),
        )) {
            const loaded = loadInstructionFile(path, 'workspace', 'instructions', sources);

            if (loaded) {
                files.push(loaded);
            }
        }

        const rootFiles = new Set(
            [...ROOT_AGENT_FILES, ...NESTED_AGENT_FILES].map((name) => join(workspaceRoot, name)),
        );

        for (const path of findNestedAgentInstructions(workspaceRoot)) {
            if (rootFiles.has(path)) {
                continue;
            }

            const loaded = loadInstructionFile(path, 'workspace', 'agents-md', sources);

            if (loaded) {
                files.push({ ...loaded, activation: 'nested' });
            }
        }
    }

    files.forEach((file, index) => {
        file.precedence = index;
    });

    return {
        files,
        always: files.filter((file) => file.activation === 'always'),
        nested: files.filter((file) => file.activation === 'nested'),
        matching: files.filter((file) => file.activation === 'matching'),
        manual: files.filter((file) => file.activation === 'manual'),
    };
}

// Compiles a Copilot `applyTo` glob (`*.py`, `src/`**`/*.ts`, `**`) into a matcher for workspace-relative POSIX paths.
export function compileGlob(pattern: string): RegExp {
    const normalized = pattern.trim().replace(/\\/gu, '/').replace(/^\.\//u, '');
    let source = '';

    for (let i = 0; i < normalized.length;) {
        if (normalized.startsWith('**/', i)) {
            source += '(?:[^/]+/)*';
            i += 3;
        } else if (normalized.startsWith('**', i)) {
            source += '.*';
            i += 2;
        } else if (normalized[i] === '*') {
            source += '[^/]*';
            i += 1;
        } else if (normalized[i] === '?') {
            source += '[^/]';
            i += 1;
        } else {
            source += normalized[i].replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
            i += 1;
        }
    }

    // eslint-disable-next-line require-unicode-regexp -- Glob wildcards match UTF-16 code units for compatibility.
    return new RegExp(`^${source}$`);
}

const globCache = new Map<string, RegExp>();

export function globMatches(pattern: string, relativePath: string): boolean {
    let regex = globCache.get(pattern);

    if (!regex) {
        regex = compileGlob(pattern);
        globCache.set(pattern, regex);
    }

    return regex.test(relativePath);
}

/** Resolves a path the agent passed to a tool to its workspace-relative form, or `undefined` when it escapes the workspace. */
export function toWorkspaceRelative(workspaceRoot: string, candidate: string): string | undefined {
    const absolute = resolve(workspaceRoot, candidate);

    if (
        absolute !== workspaceRoot &&
        !absolute.startsWith(workspaceRoot.endsWith(sep) ? workspaceRoot : `${workspaceRoot}${sep}`)
    ) {
        return undefined;
    }

    return toPosix(relative(workspaceRoot, absolute));
}

/** Renders the instruction files into the system prompt. */
export function renderInstructionContext(set: InstructionSet): string | undefined {
    const sections: string[] = [];

    if (set.always.length > 0) {
        const blocks = set.always.map((file) => `### ${file.relativePath} (${file.scope})\n${file.content}`);
        sections.push(
            `## Custom instructions\nThe following instructions come from the user's personal configuration and from this workspace. They take precedence over your defaults; workspace instructions refine personal ones. Apply them to every task.\n\n${blocks.join(
                '\n\n',
            )}`,
        );
    }

    if (set.nested.length > 0) {
        const lines = set.nested.map((file) => `- \`${file.relativePath}\``);
        sections.push(
            `## Directory instructions\nThis workspace has instruction files in subdirectories. Their content is provided automatically the first time you work with a file they cover. Follow those instructions for files under them, even when they differ from the root instructions.\n\n${lines.join(
                '\n',
            )}`,
        );
    }

    if (set.matching.length > 0) {
        const lines = set.matching.map((file) => {
            const path = file.relativePath;
            const globs = file.applyTo!.map((glob) => `\`${glob}\``).join(', ');

            return `- \`${path}\` applies to ${globs}`;
        });

        sections.push(
            `## File-pattern instructions\nThese instruction files are provided automatically when you work with a file that matches their pattern. Follow them for those files.\n\n${lines.join(
                '\n',
            )}`,
        );
    }

    if (set.manual.length > 0) {
        const lines = set.manual.map((file) => {
            const path = file.relativePath;
            const description = file.description ? `: ${file.description}` : '';

            return `- \`${path}\`${description}`;
        });

        sections.push(
            `## On-demand instructions\nThe workspace has instruction files for specific tasks. When a task matches a description below, read the file with the \`view\` tool first and follow it.\n\n${lines.join(
                '\n',
            )}`,
        );
    }

    return sections.length > 0 ? sections.join('\n\n') : undefined;
}
