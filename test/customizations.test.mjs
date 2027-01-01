// Unit tests of what the harness reads from a workspace and from the user's folders: instruction files, skills,
// custom agents, and the tool references and permissions built on top of them. They import the built runtime.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { agentId, agentRoots, discoverAgents, readAgentInstructions } from '../dist/runtime/customizations/agents.js';
import { parseFrontmatter } from '../dist/runtime/customizations/frontmatter.js';
import { discoverCustomizations } from '../dist/runtime/customizations/index.js';
import {
    discoverInstructions,
    globMatches,
    renderInstructionContext,
    toWorkspaceRelative,
} from '../dist/runtime/customizations/instructions.js';
import { discoverSkills, skillRoots } from '../dist/runtime/customizations/skills.js';
import {
    PLANNING_TOOLS,
    READ_ONLY_TOOLS,
    TOOL,
    TOOL_SETS,
    permissionPresetOf,
    permissionRulesFor,
    resolveToolRefs,
} from '../dist/runtime/tools.js';

/** Writes a file under `base`, creating the folders on the way. */
const write = (base, relative, content) => {
    const file = join(base, relative);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, content);
};

describe('personalities', () => {
    it('discovers personal and workspace files, skips invalid definitions, and refreshes edited instructions', (t) => {
        const home = mkdtempSync(join(tmpdir(), 'htp-personalities-'));
        t.after(() => rmSync(home, { recursive: true, force: true }));
        const dataDir = join(home, 'data');
        const workspaceRoot = join(home, 'workspace');
        const sources = { home, copilotHome: join(home, '.copilot'), dataDir, workspaceRoot };
        write(dataDir, 'personalities/direct.personality.md', '---\ndescription: Direct style\n---\nBe direct.');
        write(
            workspaceRoot,
            '.htp/personalities/local.personality.md',
            '---\nname: Local style\ndescription: Workspace voice\n---\nBe specific.',
        );
        write(workspaceRoot, '.htp/personalities/broken.personality.md', '---\nname: [\n---\nInvalid YAML.');
        write(workspaceRoot, '.htp/personalities/empty.personality.md', '---\ndescription: Empty\n---\n');
        write(workspaceRoot, '.htp/personalities/other.md', '---\ndescription: Other\n---\nUnrelated.');

        const snapshot = discoverCustomizations(sources);
        assert.deepEqual(
            snapshot.personalities.map(({ info, content }) => [info.name, info.scope, content]),
            [
                ['direct', 'user', 'Be direct.'],
                ['Local style', 'workspace', 'Be specific.'],
            ],
        );
        assert.deepEqual(
            discoverCustomizations({ ...sources, workspaceRoot: undefined }).personalities.map(({ info }) => info.name),
            ['direct'],
        );
        write(dataDir, 'personalities/direct.personality.md', '---\ndescription: Direct style\n---\nBe candid.');
        const updated = discoverCustomizations(sources);
        assert.notEqual(updated.fingerprint, snapshot.fingerprint);
        assert.equal(updated.personalities[0].info.id, snapshot.personalities[0].info.id);
        assert.equal(updated.personalities[0].content, 'Be candid.');
    });
});

describe('front matter', () => {
    it('splits YAML front matter from the body', () => {
        const parsed = parseFrontmatter(
            '---\nname: deploy\ntools: [read, search]\nmodel: gpt-4\nuser-invocable: false\n---\n# Body\n',
        );

        assert.deepEqual(parsed.data, {
            name: 'deploy',
            tools: ['read', 'search'],
            model: 'gpt-4',
            'user-invocable': false,
        });
        assert.equal(parsed.content, '# Body');
        assert.equal(parsed.error, undefined);
    });

    it('treats a file without front matter as all body, and reports front matter it cannot read', () => {
        assert.deepEqual(parseFrontmatter('# Just text\n'), { data: {}, content: '# Just text' });
        const broken = parseFrontmatter('---\nname: [unclosed\n---\nbody');
        assert.equal(broken.content, '');
        assert.ok(broken.error, 'the reason is reported');
        assert.ok(
            parseFrontmatter('---\nname: [unclosed\n---\nbody').error,
            'and it is reported again on the next read',
        );
        assert.equal(parseFrontmatter('---\nname: fixed\n---\nbody').data.name, 'fixed');
    });
});

describe('applyTo patterns', () => {
    it('matches file names, folders and any depth', () => {
        assert.equal(globMatches('*.ts', 'app.ts'), true);
        assert.equal(globMatches('*.ts', 'src/app.ts'), false, 'a single star does not cross folders');
        assert.equal(globMatches('**/*.ts', 'src/deep/app.ts'), true);
        assert.equal(globMatches('**/*.ts', 'app.ts'), true);
        assert.equal(globMatches('src/**/*.ts', 'src/a/b/c.ts'), true);
        assert.equal(globMatches('src/**/*.ts', 'lib/a.ts'), false);
        assert.equal(globMatches('src/**', 'src/a/b/c.ts'), true);
        assert.equal(globMatches('**', 'anything/any.where'), true);
        assert.equal(globMatches('*.py', 'app.ts'), false);
        assert.equal(globMatches('**/*.py', 'src/app.ts'), false);
        assert.equal(globMatches('src/app?.ts', 'src/app2.ts'), true);
        assert.equal(globMatches('src/app?.ts', 'src/app23.ts'), false);
        assert.equal(globMatches('v1.2/*.ts', 'v1x2/app.ts'), false, 'a dot in the pattern is a dot');
        assert.equal(globMatches('./src/*.ts', 'src/app.ts'), true, 'a leading "./" is allowed');
        assert.equal(globMatches('src\\*.ts', 'src/app.ts'), true, 'backslashes are allowed');
    });

    it('matches glob question marks as UTF-16 code units', () => {
        assert.equal(globMatches('?.txt', '😀.txt'), false);
        assert.equal(globMatches('??.txt', '😀.txt'), true);
    });

    it('resolves a path the agent passed to its form relative to the workspace', () => {
        assert.equal(toWorkspaceRelative('/work/project', 'src/app.ts'), 'src/app.ts');
        assert.equal(toWorkspaceRelative('/work/project', '/work/project/src/app.ts'), 'src/app.ts');
        assert.equal(toWorkspaceRelative('/work/project', '/work/project/src/../lib/a.ts'), 'lib/a.ts');
        assert.equal(
            toWorkspaceRelative('/work/project', '../elsewhere/a.ts'),
            undefined,
            'a path that leaves the workspace is refused',
        );
        assert.equal(toWorkspaceRelative('/work/project', '/work/project-other/a.ts'), undefined);
    });
});

describe('instruction files', () => {
    let root;
    let workspace;
    let copilotHome;
    let home;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'htp-unit-instructions-'));
        workspace = join(root, 'project');
        home = join(root, 'home');
        copilotHome = join(home, '.copilot');
        mkdirSync(workspace, { recursive: true });
        mkdirSync(copilotHome, { recursive: true });
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    const discover = () => discoverInstructions({ workspaceRoot: workspace, copilotHome, home });
    const byName = (set, name) => {
        const found = set.files.find((file) => file.name === name);
        assert.ok(found, `instruction file "${name}" was found; got ${set.files.map((file) => file.name).join(', ')}`);

        return found;
    };

    it('finds nothing in an empty workspace', () => {
        const set = discover();
        assert.deepEqual(set.files, []);
        assert.equal(renderInstructionContext(set), undefined);
    });

    it('classifies each kind of file by when it applies', () => {
        write(workspace, 'AGENTS.md', '# Root\n\nRun the tests.\n');
        write(workspace, 'src/AGENTS.md', '# Source\n\nKeep functions small.\n');
        write(workspace, '.github/copilot-instructions.md', 'Answer in English.\n');
        write(
            workspace,
            '.github/instructions/typescript.instructions.md',
            "---\napplyTo: '**/*.ts'\n---\nUse explicit return types.\n",
        );
        write(
            workspace,
            '.github/instructions/notes.instructions.md',
            '---\ndescription: Use when writing release notes.\n---\nReference the ticket ID.\n',
        );
        write(
            workspace,
            '.github/instructions/always.instructions.md',
            '---\nname: always\n---\nNo explanation without a pattern or a description.\n',
        );
        write(workspace, '.claude/rules/python.md', '---\npaths: "**/*.py"\n---\nUse type hints.\n');
        write(workspace, '.claude/rules/style.md', 'Be concise.\n');
        write(copilotHome, 'copilot-instructions.md', 'Prefer tables.\n');
        write(
            copilotHome,
            'instructions/personal.instructions.md',
            "---\napplyTo: '*.md'\n---\nUse British spelling.\n",
        );
        write(home, '.claude/CLAUDE.md', 'Ask before deleting.\n');
        write(workspace, 'node_modules/dependency/AGENTS.md', '# Dependency\n\nShould not be found.\n');

        const set = discover();
        const root = byName(set, 'AGENTS');
        assert.equal(root.activation, 'always');
        assert.equal(root.scope, 'workspace');
        assert.equal(root.relativePath, 'AGENTS.md');
        const nested = set.nested[0];
        assert.equal(nested?.relativePath, 'src/AGENTS.md');
        assert.equal(nested?.activation, 'nested', 'instructions for a subfolder load when the agent works there');
        assert.equal(
            set.files
                .filter((file) => file.name === 'copilot-instructions')
                .every((file) => file.activation === 'always'),
            true,
        );
        assert.equal(byName(set, 'typescript.instructions').activation, 'matching');
        assert.deepEqual(byName(set, 'typescript.instructions').applyTo, ['**/*.ts']);
        assert.equal(
            byName(set, 'notes.instructions').activation,
            'manual',
            'a description alone makes a file available on request',
        );
        assert.equal(byName(set, 'notes.instructions').description, 'Use when writing release notes.');
        assert.equal(
            byName(set, 'always').activation,
            'always',
            'without a pattern or a description it always applies',
        );
        assert.equal(byName(set, 'python').activation, 'matching', 'a Claude rule with paths');
        assert.equal(byName(set, 'style').activation, 'always', 'a Claude rule without paths');
        assert.equal(
            set.files.find((file) => file.name === 'copilot-instructions' && file.scope === 'workspace')?.relativePath,
            '.github/copilot-instructions.md',
        );
        const instructions = set.files.filter((file) => file.name === 'copilot-instructions');
        assert.equal(instructions.length, 2, 'the user has one too');
        assert.equal(
            instructions.find((file) => file.scope === 'user')?.relativePath,
            '~/.copilot/copilot-instructions.md',
        );
        assert.equal(byName(set, 'personal.instructions').activation, 'matching');
        assert.equal(byName(set, 'CLAUDE').activation, 'always');
        assert.equal(
            set.files.some((file) => file.path.includes('node_modules')),
            false,
            'build output and dependencies are not scanned',
        );
        assert.deepEqual(
            set.matching.map((file) => file.relativePath),
            [
                '~/.copilot/instructions/personal.instructions.md',
                '.github/instructions/typescript.instructions.md',
                '.claude/rules/python.md',
            ],
            'user guidance comes first, then workspace guidance',
        );
    });

    it('reads one agent file per folder, AGENTS.md before CLAUDE.md', () => {
        write(workspace, 'CLAUDE.md', '# Claude\n');
        write(workspace, 'AGENTS.md', '# Agents\n');
        write(workspace, 'src/CLAUDE.md', '# Claude in src\n');
        write(workspace, 'src/CONTEXT.md', '# Context in src\n');
        const set = discover();
        const rootFiles = set.files.filter(
            (file) => file.relativePath === 'AGENTS.md' || file.relativePath === 'CLAUDE.md',
        );

        assert.deepEqual(
            rootFiles.map((file) => file.relativePath),
            ['AGENTS.md'],
        );
        assert.deepEqual(
            set.nested.map((file) => file.relativePath),
            ['src/CLAUDE.md'],
        );
    });

    it('skips a file that opts out for the agent and one that is empty', () => {
        write(workspace, 'AGENTS.md', '---\nexcludeAgent: [generic, review]\n---\nNot for this agent.\n');
        write(workspace, 'CLAUDE.md', '   \n');
        assert.deepEqual(discover().files, []);
    });

    it('reads the older copilot-instructions.yml, with its per-file entries', () => {
        write(
            workspace,
            '.github/copilot-instructions.yml',
            'instructions:\n  - text: Answer briefly.\n  - text: Add type hints.\n    files:\n      - "**/*.py"\n',
        );
        const set = discover();
        const general = byName(set, 'copilot-instructions.yml');
        assert.equal(general.activation, 'always');
        assert.equal(general.content, '- Answer briefly.');
        const scoped = byName(set, 'copilot-instructions.yml #1');
        assert.equal(scoped.activation, 'matching');
        assert.deepEqual(scoped.applyTo, ['**/*.py']);
        assert.equal(scoped.content, 'Add type hints.');
    });

    it('reports instructions that cannot be parsed instead of dropping them silently', () => {
        write(workspace, '.github/instructions/broken.instructions.md', '---\napplyTo: [unclosed\n---\nBody\n');
        const broken = byName(discover(), 'broken.instructions');
        assert.ok(broken.error, 'the parse error is reported');
        write(workspace, '.github/copilot-instructions.yml', 'instructions: [unclosed\n');
        assert.match(byName(discover(), 'copilot-instructions.yml').error, /Invalid YAML/);
    });

    it('renders what always applies in full, and names the rest', () => {
        const set = discoverInstructions({ workspaceRoot: workspace, copilotHome, home });
        write(workspace, 'AGENTS.md', '# Root\n\nRun the tests.\n');
        write(workspace, 'src/AGENTS.md', '# Source\n\nKeep functions small.\n');
        write(
            workspace,
            '.github/instructions/typescript.instructions.md',
            "---\napplyTo: '**/*.ts'\n---\nUse explicit return types.\n",
        );
        write(
            workspace,
            '.github/instructions/notes.instructions.md',
            '---\ndescription: Use when writing release notes.\n---\nReference the ticket ID.\n',
        );
        const full = discoverInstructions({ workspaceRoot: workspace, copilotHome, home });
        const prompt = renderInstructionContext(full);
        assert.match(prompt, /Run the tests\./);
        assert.match(prompt, /`src\/AGENTS\.md`/, 'a file for a subfolder is named');
        assert.doesNotMatch(prompt, /Keep functions small\./, 'but its content waits until it applies');
        assert.match(prompt, /`\.github\/instructions\/typescript\.instructions\.md` applies to `\*\*\/\*\.ts`/);
        assert.match(prompt, /\.github\/instructions\/notes\.instructions\.md`: Use when writing release notes\./);
        assert.doesNotMatch(prompt, /Reference the ticket ID\./);
        assert.equal(set.always.length, 0);
    });
});

describe('skills', () => {
    let root;
    let workspace;
    let home;
    let copilotHome;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'htp-unit-skills-'));
        workspace = join(root, 'project');
        home = join(root, 'home');
        copilotHome = join(home, '.copilot');
        mkdirSync(workspace, { recursive: true });
        mkdirSync(copilotHome, { recursive: true });
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    const skill = (name, body = '1. Run the pipeline.\n', extra = '') =>
        `---\nname: ${name}\ndescription: Do the ${name} thing\n${extra}---\n${body}`;
    const byName = (skills, name) => {
        const found = skills.find((entry) => entry.name === name);
        assert.ok(found, `skill "${name}" was found; got ${skills.map((entry) => entry.name).join(', ')}`);

        return found;
    };

    it('looks in the folders of each agent, and only in the user folders when there is no workspace', () => {
        const dataDir = join(home, '.config', 'harness-the-power');
        const roots = skillRoots(workspace, copilotHome, home, dataDir);
        assert.deepEqual(
            roots.map((entry) => entry.label),
            [
                '.htp/skills',
                '.github/skills',
                '.claude/skills',
                '.agents/skills',
                '~/.config/harness-the-power/skills',
                '~/.copilot/skills',
                '~/.claude/skills',
                '~/.agents/skills',
            ],
        );
        assert.deepEqual(
            skillRoots(undefined, copilotHome, home, dataDir).map((entry) => entry.scope),
            ['user', 'user', 'user', 'user'],
        );
        assert.deepEqual(
            agentRoots(workspace, copilotHome, home, dataDir).map((entry) => entry.label),
            [
                '.htp/agents',
                '.github/agents',
                '.claude/agents',
                '.agents/agents',
                '~/.config/harness-the-power/agents',
                '~/.copilot/agents',
                '~/.claude/agents',
            ],
        );
    });

    it('reads a skill with its flags, and explains one it cannot use', () => {
        write(
            workspace,
            '.agents/skills/audit/SKILL.md',
            skill('audit', 'Check the diff.\n', 'argument-hint: [scope]\ndisable-model-invocation: true\n'),
        );
        write(workspace, '.agents/skills/quiet/SKILL.md', skill('quiet', '', 'user-invocable: false\n'));
        write(workspace, '.github/skills/deploy/SKILL.md', '---\ndescription: Missing a name\n---\nDeploy.\n');
        write(workspace, '.github/skills/untitled/SKILL.md', 'No front matter at all.\n');
        write(workspace, '.github/skills/broken/SKILL.md', '---\nname: [unclosed\n---\nBody\n');
        write(workspace, '.github/skills/not-a-skill/README.md', 'A folder without SKILL.md.\n');
        write(workspace, '.github/skills/notes.md', 'A file is not a skill.\n');

        const skills = discoverSkills(skillRoots(workspace, copilotHome, home));
        const audit = byName(skills, 'audit');
        assert.equal(audit.description, 'Do the audit thing');
        assert.equal(audit.scope, 'workspace');
        assert.equal(audit.relativePath, '.agents/skills/audit');
        assert.equal(audit.argumentHint, '[scope]');
        assert.equal(audit.disableModelInvocation, true);
        assert.equal(audit.userInvocable, true);
        assert.equal(audit.error, undefined);
        assert.equal(byName(skills, 'quiet').userInvocable, false);
        assert.match(byName(skills, 'quiet').error, /no instructions/i);
        assert.match(byName(skills, 'broken').error, /Invalid frontmatter/);
        assert.ok(byName(skills, 'deploy').error, 'a skill without a name is reported');
        const untitled = byName(skills, 'untitled');
        assert.equal(untitled.name, 'untitled', 'the folder name is used when the file has no front matter');
        assert.equal(
            skills.some((entry) => entry.name === 'not-a-skill'),
            false,
        );
    });

    it('lists a skill once however many folders link to it', () => {
        write(home, '.copilot/skills/greet/SKILL.md', skill('greet', 'Say hello.\n'));

        for (const folder of ['.agents', '.claude']) {
            mkdirSync(join(workspace, folder, 'skills'), { recursive: true });
        }

        // One skill, linked into the workspace twice under two folder names.
        symlinkSync(join(home, '.copilot', 'skills', 'greet'), join(workspace, '.agents', 'skills', 'greet'), 'dir');
        symlinkSync(
            join(home, '.copilot', 'skills', 'greet'),
            join(workspace, '.claude', 'skills', 'greet-alias'),
            'dir',
        );

        const { skills } = discoverCustomizations({ workspaceRoot: workspace, copilotHome, home });
        assert.deepEqual(
            skills.map((entry) => entry.name),
            ['greet'],
        );
        assert.equal(
            skills[0].scope,
            'workspace',
            'the scope of the first folder that has it, and the workspace folders come first',
        );
        assert.equal(skills[0].shadowed, false, 'nothing shadows it');
        assert.ok(
            skills[0].path.startsWith(join(home, '.copilot', 'skills', 'greet')),
            'the agent is pointed at the real folder',
        );
    });

    it('marks a user skill that a workspace skill of the same name shadows', () => {
        write(home, '.agents/skills/review/SKILL.md', skill('review', 'The user way.\n'));
        write(workspace, '.github/skills/review/SKILL.md', skill('review', 'The workspace way.\n'));
        const { skills } = discoverCustomizations({ workspaceRoot: workspace, copilotHome, home });
        assert.equal(skills.length, 2);
        assert.equal(
            byName(skills, 'review').scope,
            'workspace',
            'the workspace one comes first, so it is the one resolved',
        );
        assert.equal(skills.find((entry) => entry.scope === 'user').shadowed, true);
    });
});

describe('custom agents', () => {
    let root;
    let workspace;
    let home;
    let copilotHome;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'htp-unit-agents-'));
        workspace = join(root, 'project');
        home = join(root, 'home');
        copilotHome = join(home, '.copilot');
        mkdirSync(workspace, { recursive: true });
        mkdirSync(copilotHome, { recursive: true });
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    const byName = (agents, name) => {
        const found = agents.find((entry) => entry.name === name);
        assert.ok(found, `agent "${name}" was found; got ${agents.map((entry) => entry.name).join(', ')}`);

        return found;
    };

    it('derives a stable id from the name', () => {
        assert.equal(agentId('Code Reviewer'), 'agent:code-reviewer');
        assert.equal(agentId('Front-end_dev'), 'agent:front-end_dev', 'letters, digits, `_`, `-` are kept');
        assert.equal(agentId('A  B'), 'agent:a-b');
    });

    it('reads a Copilot agent file', () => {
        write(
            workspace,
            '.github/agents/reviewer.agent.md',
            "---\nname: Reviewer\ndescription: Review code for correctness\ntools: ['read', 'search']\nmodel: gpt-4\nreasoning-effort: high\nskills: [review, security]\nargument-hint: [scope]\nuser-invocable: false\n---\nReport actionable findings.\n",
        );
        const reviewer = byName(discoverAgents(agentRoots(workspace, copilotHome, home)), 'Reviewer');
        assert.equal(reviewer.id, 'agent:reviewer');
        assert.equal(reviewer.scope, 'workspace');
        assert.equal(reviewer.relativePath, '.github/agents/reviewer.agent.md');
        assert.deepEqual(reviewer.tools, ['read', 'search']);
        assert.deepEqual(reviewer.model, ['gpt-4']);
        assert.equal(reviewer.reasoningEffort, 'high');
        assert.deepEqual(reviewer.skills, ['review', 'security']);
        assert.equal(reviewer.argumentHint, '[scope]');
        assert.equal(reviewer.userInvocable, false);
        assert.equal(reviewer.disableModelInvocation, false);
        assert.equal(reviewer.error, undefined);
        assert.equal(readAgentInstructions(reviewer), 'Report actionable findings.');
    });

    it('maps the tool names of a Claude agent file onto Copilot aliases', () => {
        write(
            workspace,
            '.claude/agents/explorer.md',
            '---\nname: explorer\ndescription: Explore the repository\ntools: Read, Grep, Bash, NotebookEdit, mcp__docs__search\n---\nExplore.\n',
        );
        const explorer = byName(discoverAgents(agentRoots(workspace, copilotHome, home)), 'explorer');
        assert.deepEqual(
            explorer.tools,
            ['read', 'search', 'execute', 'edit', 'mcp__docs__search'],
            'a comma-separated list is accepted; names that are not aliases stay as written',
        );
    });

    it('maps every alias Copilot documents, in either format and whatever the case', () => {
        write(
            workspace,
            '.github/agents/all.agent.md',
            "---\nname: all\ndescription: Names every alias\ntools: ['Execute', 'shell', 'Read', 'NotebookRead', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'search', 'Grep', 'Glob', 'agent', 'custom-agent', 'Task', 'todo', 'TodoWrite', 'some-mcp-server/some-tool']\n---\nBody\n",
        );
        const agent = byName(discoverAgents(agentRoots(workspace, copilotHome, home)), 'all');
        assert.deepEqual(agent.tools, [
            'execute',
            'execute',
            'read',
            'read',
            'edit',
            'edit',
            'edit',
            'edit',
            'search',
            'search',
            'search',
            'agent',
            'agent',
            'agent',
            'todo',
            'todo',
            'some-mcp-server/some-tool',
        ]);
        // The same names in a Claude file, where they are the names of Claude's tools.
        write(
            workspace,
            '.claude/agents/same.md',
            '---\nname: same\ndescription: The same names in a Claude file\ntools: Bash, BashOutput, KillShell\n---\nBody\n',
        );
        assert.deepEqual(byName(discoverAgents(agentRoots(workspace, copilotHome, home)), 'same').tools, [
            'execute',
            'execute',
            'execute',
        ]);
    });

    it('keeps a tool name that is no alias as written, which the resolver then ignores', () => {
        write(
            workspace,
            '.github/agents/grepper.agent.md',
            "---\nname: grepper\ndescription: Names a tool of its own\ntools: ['my-own-tool']\n---\nBody\n",
        );
        const agent = byName(discoverAgents(agentRoots(workspace, copilotHome, home)), 'grepper');
        assert.deepEqual(agent.tools, ['my-own-tool']);
    });

    it("reads which agents `Agent(type)` may start, and takes the list off the tool's name", () => {
        const file = (tools) =>
            `---\nname: nested\ndescription: Delegates to some agents only\ntools: [${tools}]\n---\nBody\n`;

        write(workspace, '.github/agents/nested.agent.md', file("'read', 'Agent(reviewer, verifier)'"));
        const agent = byName(discoverAgents(agentRoots(workspace, copilotHome, home)), 'nested');
        assert.deepEqual(agent.tools, ['read', 'agent']);
        assert.deepEqual(agent.allowedSubagents, ['reviewer', 'verifier']);
        assert.equal(agent.canDelegate, true);

        // The agent tool without a list allows any agent; one that is not allowed at all allows none.
        write(workspace, '.github/agents/nested.agent.md', file("'read', 'agent'"));
        const any = byName(discoverAgents(agentRoots(workspace, copilotHome, home)), 'nested');
        assert.equal(any.allowedSubagents, undefined, 'no list: any agent may be started');
        write(workspace, '.github/agents/nested.agent.md', file("'read', 'Agent()'"));
        assert.equal(
            byName(discoverAgents(agentRoots(workspace, copilotHome, home)), 'nested').allowedSubagents,
            undefined,
            'an empty list allows any agent',
        );
    });

    it('gives an agent every tool when `tools` is absent or a star, and none when it is empty', () => {
        const file = (tools) => {
            const toolsLine = tools === undefined ? '' : `tools: ${tools}\n`;

            return `---\nname: scoped\ndescription: Has a scope of tools\n${toolsLine}---\nBody\n`;
        };
        const read = (tools) => {
            write(workspace, '.github/agents/scoped.agent.md', file(tools));

            return byName(discoverAgents(agentRoots(workspace, copilotHome, home)), 'scoped');
        };

        assert.equal(read(undefined).tools, undefined, 'absent: every tool');
        assert.deepEqual(read("['*']").tools, ['*']);
        // An empty list is not the absence of a list: Copilot disables every tool for it.
        const none = read('[]');
        assert.deepEqual(none.tools, []);
        assert.equal(none.canDelegate, false, 'so the agent cannot start another either');
        assert.equal(read(undefined).canDelegate, true);
        assert.equal(read("['read']").canDelegate, false);
        assert.equal(read("['read', 'agent']").canDelegate, true);
    });

    it('reads the tools a front matter takes away', () => {
        write(
            workspace,
            '.claude/agents/restricted.md',
            '---\nname: restricted\ndescription: Reads, and may not delegate\ndisallowedTools: Agent, Bash\n---\nBody\n',
        );
        const agent = byName(discoverAgents(agentRoots(workspace, copilotHome, home)), 'restricted');
        assert.equal(agent.tools, undefined, 'nothing allowed in particular: every tool');
        assert.deepEqual(agent.disallowedTools, ['agent', 'execute']);
        assert.equal(agent.canDelegate, false, 'the agent tool is taken away');
        // The same in the kebab-case spelling.
        write(
            workspace,
            '.claude/agents/kebab.md',
            '---\nname: kebab\ndescription: The other spelling\ndisallowed-tools: Write\n---\nBody\n',
        );
        assert.deepEqual(byName(discoverAgents(agentRoots(workspace, copilotHome, home)), 'kebab').disallowedTools, [
            'edit',
        ]);
    });

    it('explains an agent file it cannot use', () => {
        write(workspace, '.github/agents/nodescription.agent.md', '---\nname: NoDescription\n---\nBody\n');
        write(workspace, '.github/agents/nobody.agent.md', '---\nname: Nobody\ndescription: Has no body\n---\n');
        write(workspace, '.github/agents/broken.agent.md', '---\nname: [unclosed\n---\nBody\n');
        write(workspace, '.github/agents/README.md', '# Not an agent, but it ends in .md\n');
        const agents = discoverAgents(agentRoots(workspace, copilotHome, home));
        assert.match(byName(agents, 'NoDescription').error, /no description/);
        assert.match(byName(agents, 'Nobody').error, /no instructions/);
        assert.match(byName(agents, 'broken').error, /Invalid frontmatter/);
        assert.match(
            byName(agents, 'README').error,
            /no description/,
            'any Markdown file in the folder counts, as in Copilot',
        );
    });

    it('lets the workspace override the user when both define an agent of the same name', () => {
        write(home, '.copilot/agents/helper.md', '---\nname: helper\ndescription: The user helper\n---\nUser body.\n');
        write(
            workspace,
            '.github/agents/helper.agent.md',
            '---\nname: helper\ndescription: The workspace helper\n---\nWorkspace body.\n',
        );
        const agents = discoverAgents(agentRoots(workspace, copilotHome, home));
        assert.equal(agents.length, 1);
        assert.equal(agents[0].scope, 'workspace');
    });

    it('changes when a file it read changes', () => {
        const before = discoverCustomizations({ workspaceRoot: workspace, copilotHome, home });
        write(workspace, 'AGENTS.md', '# Root\n');
        const after = discoverCustomizations({ workspaceRoot: workspace, copilotHome, home });
        assert.notEqual(before.fingerprint, after.fingerprint);
        assert.equal(
            discoverCustomizations({ workspaceRoot: workspace, copilotHome, home }).fingerprint,
            after.fingerprint,
            'and stays the same while nothing changes',
        );
    });
});

describe('tool references and permissions', () => {
    const available = new Set([...TOOL_SETS.read, ...TOOL_SETS.edit, ...TOOL_SETS.execute, 'skill', 'submit_plan']);
    const mcpTools = new Set(['docs_search', 'docs_fetch', 'github_create_issue']);

    it('gives an agent every tool when it names none or a star', () => {
        assert.equal(resolveToolRefs(undefined, available, mcpTools), undefined);
        // An empty list is a decision too: Copilot disables every tool for it.
        assert.deepEqual(resolveToolRefs([], available, mcpTools), []);
        assert.deepEqual(
            resolveToolRefs(['no-such-tool'], available, mcpTools),
            [],
            'so does a list whose names are all unknown',
        );
        assert.equal(resolveToolRefs(['*'], available, mcpTools), undefined);
    });

    it('expands Copilot built-in tools to the tools they stand for', () => {
        const resolved = resolveToolRefs(['edit'], available, mcpTools);
        assert.deepEqual(resolved.sort(), [...TOOL_SETS.edit].sort());
        assert.equal(resolveToolRefs(['search'], available, mcpTools).includes('search_content'), true);
        assert.equal(
            resolveToolRefs(['search'], available, mcpTools).includes('view'),
            false,
            'search does not read files',
        );
    });

    it('resolves single tools, whole MCP servers and single MCP tools, and ignores what does not exist', () => {
        assert.deepEqual(
            resolveToolRefs(['read', 'view'], available, mcpTools).sort(),
            [...TOOL_SETS.read].sort(),
            'a tool named twice appears once',
        );
        assert.deepEqual(resolveToolRefs(['docs/*'], available, mcpTools).sort(), ['docs_fetch', 'docs_search']);
        assert.deepEqual(
            resolveToolRefs(['github_create_issue', 'docs/fetch'], available, mcpTools).sort(),
            ['docs_fetch', 'github_create_issue'],
            'an MCP tool by its exposed name, and by server and tool',
        );
        assert.deepEqual(
            resolveToolRefs(['github'], available, mcpTools),
            ['github_create_issue'],
            "a server's name alone gives all of its tools",
        );
        assert.deepEqual(
            resolveToolRefs(['docs/nope'], available, mcpTools),
            [],
            'a tool the server does not have is ignored',
        );
        assert.deepEqual(resolveToolRefs(['no-such-tool', ' '], available, mcpTools), []);
    });

    it('keeps Plan mode to reading, the plan file and the plan itself', () => {
        assert.equal(PLANNING_TOOLS.includes(TOOL.submitPlan), true);
        assert.equal(PLANNING_TOOLS.includes(TOOL.writePlan), true);
        assert.equal(PLANNING_TOOLS.includes(TOOL.view), true);

        for (const tool of [
            TOOL.writeFile,
            TOOL.editFile,
            TOOL.deletePath,
            TOOL.mkdir,
            TOOL.applyPatch,
            TOOL.executeCommand,
            TOOL.astEdit,
        ]) {
            assert.equal(PLANNING_TOOLS.includes(tool), false, `${tool} is not available in Plan mode`);
            assert.equal(READ_ONLY_TOOLS.includes(tool), false, `${tool} is not available in Ask mode`);
        }

        assert.equal(READ_ONLY_TOOLS.includes(TOOL.writePlan), false, 'Ask mode cannot write even a plan');
    });

    it('asks before terminal commands and MCP tools by default, and never with the other preset', () => {
        const manual = permissionRulesFor('manual');
        assert.deepEqual(manual.categories, {
            read: 'allow',
            edit: 'allow',
            mcp: 'ask',
            execute: 'ask',
            other: 'allow',
        });
        assert.deepEqual(permissionRulesFor('allow-all').categories, {
            read: 'allow',
            edit: 'allow',
            mcp: 'allow',
            execute: 'allow',
            other: 'allow',
        });
        assert.equal(permissionPresetOf(manual), 'manual');
        assert.equal(permissionPresetOf(permissionRulesFor('allow-all')), 'allow-all');
        manual.categories.execute = 'allow';
        assert.equal(permissionRulesFor('manual').categories.execute, 'ask', 'each session gets its own copy');
    });
});
