import type { AppController } from '../../state/controller';

export type CreationScope = 'global' | 'workspace';

interface FileTemplate {
    title: string;
    icon: string;
    /** Paths relative to each scope's root; `NAME` is replaced by the chosen name. */
    paths: Record<CreationScope, string>;
    content: (name: string, scope: CreationScope) => string;
    /** Asks for the name; templates without it have a fixed file name. */
    name?: { label: string; title: string; placeholder: string };
}

export const TEMPLATES: FileTemplate[] = [
    {
        title: 'Instruction file (.instructions.md)',
        icon: 'file-text',
        name: {
            label: 'Name',
            title: 'New instruction file',
            placeholder: 'coding-style',
        },
        paths: { global: 'instructions/NAME.instructions.md', workspace: '.htp/instructions/NAME.instructions.md' },
        content: () =>
            "---\napplyTo: '**'\n---\n\nDescribe what the agent should keep in mind for files that match the pattern.\n",
    },
    {
        title: 'AGENTS.md',
        icon: 'file-text',
        paths: { global: 'AGENTS.md', workspace: 'AGENTS.md' },
        content: (_name, scope) =>
            scope === 'workspace'
                ? '# Project instructions\n\nDescribe the project, its conventions and the commands the agent should use.\n'
                : '# Global instructions\n\nDescribe the conventions the agent should follow in your chats and workspaces.\n',
    },
    {
        title: 'Skill',
        icon: 'zap',
        name: {
            label: 'Skill name',
            title: 'New skill',
            placeholder: 'lowercase-letters-digits-and-hyphens',
        },
        paths: { global: 'skills/NAME/SKILL.md', workspace: '.htp/skills/NAME/SKILL.md' },
        content: (name) =>
            `---\nname: ${name}\ndescription: Describe what the skill does and when to use it.\n---\n\n# ${name}\n\n1. Describe the steps the agent should follow.\n`,
    },
    {
        title: 'Custom agent',
        icon: 'users',
        name: {
            label: 'Agent name',
            title: 'New custom agent',
            placeholder: 'reviewer',
        },
        paths: { global: 'agents/NAME.agent.md', workspace: '.htp/agents/NAME.agent.md' },
        content: (name) =>
            `---\nname: ${name}\ndescription: Describe what this agent does and when to use it.\ntools: ['read', 'search']\n---\n\nDescribe the agent's role and the instructions it must follow.\n`,
    },
    {
        title: 'Personality',
        icon: 'file-text',
        name: { label: 'Personality name', title: 'New personality', placeholder: 'concise' },
        paths: { global: 'personalities/NAME.personality.md', workspace: '.htp/personalities/NAME.personality.md' },
        content: (name) =>
            `---\nname: "${name}"\ndescription: Describe the agent's communication style.\n---\n\nDescribe how the agent should communicate.\n`,
    },
    {
        title: 'Hooks config',
        icon: 'signal',
        name: { label: 'File name', title: 'New hooks file', placeholder: 'my-hooks' },
        paths: { global: 'hooks/NAME.json', workspace: '.htp/hooks/NAME.json' },
        content: () =>
            `${JSON.stringify(
                {
                    version: 1,
                    hooks: {
                        sessionStart: [
                            {
                                command:
                                    'echo \'{"additionalContext": "Describe what the agent should keep in mind in every session."}\'',
                                timeoutSec: 30,
                            },
                        ],
                    },
                },
                null,
                4,
            )}\n`,
    },
    {
        title: 'MCP servers config',
        icon: 'api',
        paths: { global: 'mcp-config.json', workspace: '.mcp.json' },
        content: () =>
            `${JSON.stringify({ mcpServers: { docs: { type: 'http', url: 'https://example.com/mcp', tools: ['*'] } } }, null, 4)}\n`,
    },
    {
        title: 'Language servers config',
        icon: 'bug',
        paths: { global: 'lsp-config.json', workspace: '.htp/lsp.json' },
        // Written out by hand where the formatter of a project would not keep `JSON.stringify`: it puts an array
        // with one short entry over three lines.
        // A config of the workspace names the server where the project installed it, so it starts however the app
        // is launched; `workspaceFolder` means nothing in a personal config, which applies to every folder, so
        // that one names the command and relies on it being on the PATH.
        content: (_name, scope) =>
            `{\n    "lspServers": {\n        "typescript": {\n            "command": ${JSON.stringify(
                scope === 'workspace'
                    ? '${workspaceFolder}/node_modules/.bin/typescript-language-server'
                    : 'typescript-language-server',
            )},\n            "args": ["--stdio"],\n            "fileExtensions": { ".ts": "typescript", ".tsx": "typescriptreact", ".js": "javascript" }\n        }\n    }\n}\n`,
    },
];

/** Drops leading and trailing dashes without a regular expression. */
function trimDashes(value: string): string {
    let start = 0;
    let end = value.length;

    while (start < end && value[start] === '-') {
        start += 1;
    }

    while (end > start && value[end - 1] === '-') {
        end -= 1;
    }

    return value.slice(start, end);
}

/**
 * Creates a customization file from a template in the selected scope, then opens it.
 * Templates with a name to choose ask for it first, and give up when the user does.
 */
export async function createFromTemplate(
    app: AppController,
    template: FileTemplate,
    context: { root: string; scope: CreationScope; workspacePath?: string },
): Promise<void> {
    let answer: string | undefined;

    if (template.name) {
        try {
            answer = await app.askText({
                title: template.name.title,
                label: template.name.label,
                placeholder: template.name.placeholder,
                confirmLabel: 'Create',
            });
        } catch (error) {
            app.fail(error, 'Asking for a name');

            return;
        }

        if (!answer) {
            return;
        }
    }

    const slug = (answer ?? 'item').toLowerCase().replace(/[^a-z0-9_-]+/gu, '-');
    const name = trimDashes(slug) || 'item';
    const path = `${context.root}/${template.paths[context.scope].replace('NAME', name)}`;

    try {
        if (await app.api.pathExists(path)) {
            app.toast('warning', 'Customization already exists', path);

            return;
        }

        await app.api.createEntry(path, 'file', template.content(name, context.scope));
        app.filesChanged();
        await app.api.refreshWorkspace(context.workspacePath);
        await app.loadCustomizations();
        await app.revealFile(path, 1);
    } catch (error) {
        app.fail(error, 'Creating the customization');
    }
}
