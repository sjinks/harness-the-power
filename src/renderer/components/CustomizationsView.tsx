import { type ReactNode, useState } from 'react';
import type {
    AgentInfo,
    Customizations,
    HookInfo,
    InstructionFileInfo,
    LspServerInfo,
    McpServerInfo,
    SkillInfo,
    ToolInfo,
    ToolModeInfo,
} from '../../shared/protocol';
import { homeRelative, truncate } from '../lib/format';
import { workspaceName } from '../state/app';
import type { AppController } from '../state/controller';
import { useStore } from '../state/store';
import { Dropdown, DropdownItem, Icon, IconButton } from './ui';

type Section = 'instructions' | 'skills' | 'agents' | 'mcp' | 'lsp' | 'hooks' | 'tools';
type Scope = 'user' | 'workspace' | 'builtin';

const SECTIONS: { id: Section; label: string; count: (view: Customizations) => number }[] = [
    { id: 'instructions', label: 'Instructions', count: (view) => view.instructions.length },
    { id: 'skills', label: 'Skills', count: (view) => view.skills.length },
    { id: 'agents', label: 'Agents', count: (view) => view.agents.length },
    { id: 'mcp', label: 'MCP servers', count: (view) => view.mcpServers.length },
    {
        id: 'lsp',
        label: 'Language servers',
        count: (view) => view.lspServers.filter((server) => server.scope !== 'builtin').length,
    },
    { id: 'hooks', label: 'Hooks', count: (view) => view.hooks.length },
    {
        id: 'tools',
        label: 'Tools',
        count: (view) => (view.toolListing.ok ? (defaultMode(view.toolListing.modes)?.tools.length ?? 0) : 0),
    },
];

const ACTIVATION_LABELS: Record<InstructionFileInfo['activation'], string> = {
    always: 'Applied to every request',
    nested: 'Loaded when the agent works in its folder',
    matching: 'Loaded for matching files',
    manual: 'On demand',
};

const MCP_STATUS: Record<McpServerInfo['status'], { label: string; tone: string }> = {
    stopped: { label: 'Stopped', tone: 'chrome' },
    connecting: { label: 'Connecting', tone: 'yellow' },
    connected: { label: 'Connected', tone: 'green' },
    'needs-auth': { label: 'Sign-in required', tone: 'yellow' },
    error: { label: 'Error', tone: 'magenta' },
};

const LSP_STATUS: Record<LspServerInfo['status'], { label: string; tone: string }> = {
    idle: { label: 'Ready', tone: 'green' },
    starting: { label: 'Starting', tone: 'yellow' },
    ready: { label: 'Running', tone: 'green' },
    error: { label: 'Configuration error', tone: 'magenta' },
    unavailable: { label: 'Not installed', tone: 'chrome' },
};

/** Whether a server is held back until the user trusts the folder it comes from. */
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

function waitsForTrust(server: { error?: string }): boolean {
    return /trust/i.test(server.error ?? '');
}

function Badge({
    tone,
    children,
    title,
}: {
    readonly tone: string;
    readonly children: ReactNode;
    readonly title?: string;
}): React.ReactNode {
    return (
        <span className={`cyber-badge cyber-badge--sm cyber-badge--${tone}`} title={title}>
            {children}
        </span>
    );
}

function ScopeBadge({ scope }: { readonly scope: Scope }): React.ReactNode {
    return <Badge tone={scope === 'workspace' ? 'cyan' : 'chrome'}>{scope}</Badge>;
}

function NameCell({ name, detail }: { readonly name: string; readonly detail?: string }): React.ReactNode {
    return (
        <div className="htp-cell">
            <div className="htp-truncate" title={name}>
                {name}
            </div>
            {detail && (
                <div className="htp-text-muted htp-cell__detail" title={detail}>
                    {truncate(detail, 160)}
                </div>
            )}
        </div>
    );
}

function FileLink({
    path,
    home,
    onOpen,
}: {
    readonly path: string;
    readonly onOpen: (path: string) => void;
    readonly home?: string;
}): React.ReactNode {
    return (
        <button type="button" className="htp-link htp-truncate" title={`Open ${path}`} onClick={() => onOpen(path)}>
            <Icon name="file-code" size={13} />
            {homeRelative(path, home)}
        </button>
    );
}

function Table({
    head,
    children,
    className,
}: {
    readonly head: string[];
    readonly children: ReactNode;
    /** For a table whose columns are laid out differently from the usual file, scope, status and path. */
    readonly className?: string;
}): React.ReactNode {
    return (
        <table className={`cyber-table cyber-table--compact cyber-table--bordered htp-table ${className ?? ''}`}>
            <thead>
                <tr>
                    {head.map((title) => (
                        <th key={title}>{title}</th>
                    ))}
                </tr>
            </thead>
            <tbody>{children}</tbody>
        </table>
    );
}

interface ViewProps {
    readonly app: AppController;
    readonly view: Customizations;
    readonly home: string | undefined;
    readonly open: (path: string) => void;
}

function InstructionsTable({ view, home, open }: ViewProps): React.ReactNode {
    return (
        <Table head={['File', 'Scope', 'Activation', 'Path']}>
            {view.instructions.map((file) => (
                <tr key={file.path}>
                    <td>
                        <NameCell name={file.name} detail={file.description ?? file.applyTo?.join(', ')} />
                    </td>
                    <td>
                        <ScopeBadge scope={file.scope} />
                    </td>
                    <td>
                        {file.error ? (
                            <Badge tone="magenta" title={file.error}>
                                Invalid
                            </Badge>
                        ) : (
                            <Badge tone="chrome">{ACTIVATION_LABELS[file.activation]}</Badge>
                        )}
                    </td>
                    <td>
                        <FileLink path={file.path} home={home} onOpen={open} />
                    </td>
                </tr>
            ))}
        </Table>
    );
}

function SkillsTable({ view, home, open }: ViewProps): React.ReactNode {
    return (
        <Table head={['Skill', 'Scope', 'Status', 'Path']}>
            {view.skills.map((skill: SkillInfo) => (
                <tr key={skill.path}>
                    <td>
                        <NameCell name={skill.name} detail={skill.description} />
                    </td>
                    <td>
                        <ScopeBadge scope={skill.scope} />
                    </td>
                    <td>
                        {skill.error ? (
                            <Badge tone="magenta" title={skill.error}>
                                Invalid
                            </Badge>
                        ) : skill.shadowed ? (
                            <Badge tone="chrome" title="A workspace skill with the same name takes precedence.">
                                Shadowed
                            </Badge>
                        ) : (
                            <Badge tone="green">
                                {!skill.userInvocable
                                    ? 'Model only'
                                    : skill.disableModelInvocation
                                      ? 'Slash command only'
                                      : 'Available'}
                            </Badge>
                        )}
                    </td>
                    <td>
                        <FileLink path={`${skill.path}/SKILL.md`} home={home} onOpen={open} />
                    </td>
                </tr>
            ))}
        </Table>
    );
}

function AgentsTable({ view, home, open }: ViewProps): React.ReactNode {
    return (
        <Table head={['Agent', 'Scope', 'Available as', 'Path']}>
            {view.agents.map((agent: AgentInfo) => (
                <tr key={agent.path}>
                    <td>
                        <NameCell
                            name={agent.name}
                            detail={[
                                agent.description,
                                agent.tools ? `tools: ${agent.tools.join(', ')}` : undefined,
                                agent.model ? `model: ${agent.model.join(', ')}` : undefined,
                                agent.hooks ? `hooks: ${agent.hooks.join(', ')}` : undefined,
                            ]
                                .filter(Boolean)
                                .join(' · ')}
                        />
                    </td>
                    <td>
                        <ScopeBadge scope={agent.scope} />
                    </td>
                    <td>
                        {agent.error ? (
                            <Badge tone="magenta" title={agent.error}>
                                Invalid
                            </Badge>
                        ) : (
                            <Badge tone="green">
                                {!agent.userInvocable
                                    ? 'Subagent only'
                                    : agent.disableModelInvocation
                                      ? 'Agent only'
                                      : 'Agent and subagent'}
                            </Badge>
                        )}
                    </td>
                    <td>
                        <FileLink path={agent.path} home={home} onOpen={open} />
                    </td>
                </tr>
            ))}
        </Table>
    );
}

function McpTable({ app, view, home, open }: ViewProps): React.ReactNode {
    return (
        <Table head={['Server', 'Scope', 'Status', 'Transport', 'Config']}>
            {view.mcpServers.map((server) => (
                <tr key={`${server.scope}:${server.name}`}>
                    <td>
                        <NameCell
                            name={server.name}
                            detail={server.command ? [server.command, ...(server.args ?? [])].join(' ') : server.url}
                        />
                    </td>
                    <td>
                        <ScopeBadge scope={server.scope} />
                    </td>
                    <td>
                        <div className="htp-row htp-row--wrap">
                            <Badge
                                tone={waitsForTrust(server) ? 'yellow' : MCP_STATUS[server.status].tone}
                                title={server.error}
                            >
                                {waitsForTrust(server) ? 'Waiting for trust' : MCP_STATUS[server.status].label}
                            </Badge>
                            {server.status === 'needs-auth' && (
                                <button
                                    type="button"
                                    className="cyber-btn cyber-btn--ghost cyber-btn--sm"
                                    onClick={() =>
                                        void app.api.authenticateMcp(server.name, view.workspacePath || undefined)
                                    }
                                >
                                    Sign in
                                </button>
                            )}
                        </div>
                        {server.error && (
                            <div className="htp-text-muted htp-cell__detail" title={server.error}>
                                {truncate(server.error, 120)}
                            </div>
                        )}
                    </td>
                    <td className="htp-text-muted">
                        {server.transport}
                        {server.tools.length > 0 && ` · ${server.tools.length} tools`}
                    </td>
                    <td>
                        <FileLink path={server.sourceFile} home={home} onOpen={open} />
                    </td>
                </tr>
            ))}
        </Table>
    );
}

function LspTable({ view }: { readonly view: Customizations }): React.ReactNode {
    return (
        <Table head={['Server', 'Scope', 'Status', 'Command', 'Extensions']}>
            {view.lspServers.map((server) => (
                <tr key={server.name}>
                    <td>
                        <NameCell name={server.name} />
                    </td>
                    <td>
                        <ScopeBadge scope={server.scope} />
                    </td>
                    <td>
                        <Badge
                            tone={
                                waitsForTrust(server)
                                    ? 'yellow'
                                    : server.enabled
                                      ? LSP_STATUS[server.status].tone
                                      : 'chrome'
                            }
                            title={server.error}
                        >
                            {waitsForTrust(server)
                                ? 'Waiting for trust'
                                : server.enabled
                                  ? LSP_STATUS[server.status].label
                                  : 'Disabled'}
                        </Badge>
                    </td>
                    <td className="htp-text-muted htp-truncate" title={server.command}>
                        {[server.command, ...(server.args ?? [])].filter(Boolean).join(' ') || '—'}
                    </td>
                    <td className="htp-text-muted htp-truncate" title={Object.keys(server.fileExtensions).join(', ')}>
                        {Object.keys(server.fileExtensions).join(' ') ||
                            (server.scope === 'builtin' ? 'Built-in file types' : '')}
                    </td>
                </tr>
            ))}
        </Table>
    );
}

/** Where a hook comes from, and whose it is when a custom agent declares it. */
function HookScope({ hook }: { readonly hook: HookInfo }): React.ReactNode {
    const tone = hook.source === 'workspace' ? 'cyan' : hook.source === 'policy' ? 'magenta' : 'chrome';
    return (
        <Badge tone={tone} title={hook.agent ? `Declared in the front matter of ${hook.agent.name}` : undefined}>
            {hook.source === 'agent' ? `agent: ${hook.agent?.name ?? ''}` : hook.source}
        </Badge>
    );
}

function HooksTable({ view, home, open }: ViewProps): React.ReactNode {
    return (
        <>
            <Table head={['Event', 'Scope', 'What runs', 'Matcher', 'Status', 'Source']}>
                {view.hooks.map((hook) => (
                    <tr key={`${hook.source}:${hook.sourceFile}:${hook.event}:${hook.summary}`}>
                        <td className="htp-text-muted">{hook.event}</td>
                        <td>
                            <HookScope hook={hook} />
                        </td>
                        <td>
                            <NameCell name={hook.kind} detail={hook.summary} />
                        </td>
                        <td className="htp-text-muted htp-truncate" title={hook.matcher}>
                            {hook.matcher ?? '—'}
                        </td>
                        <td>
                            {hook.enabled ? (
                                <Badge tone="green">Runs</Badge>
                            ) : waitsForTrust({ error: hook.error }) ? (
                                <Badge tone="yellow" title={hook.error}>
                                    Waiting for trust
                                </Badge>
                            ) : (
                                <Badge tone="chrome" title={hook.error}>
                                    Disabled
                                </Badge>
                            )}
                        </td>
                        <td>
                            <FileLink path={hook.sourceFile} home={home} onOpen={open} />
                        </td>
                    </tr>
                ))}
            </Table>
            {view.hookIssues.length > 0 && (
                <ul className="htp-view__intro" aria-label="Problems in hook configuration">
                    {view.hookIssues.map((issue) => (
                        <li key={`${issue.file}:${issue.event}:${issue.reason}`} title={issue.file}>
                            Invalid hook configuration in {homeRelative(issue.file, home)}
                            {issue.event ? `, ${issue.event}` : ''}: {issue.reason}
                        </li>
                    ))}
                </ul>
            )}
        </>
    );
}

/** The mode the tab opens on: the one new sessions start in, else the first there is. */
function defaultMode(modes: ToolModeInfo[]): ToolModeInfo | undefined {
    return modes.find((mode) => mode.isDefault) ?? modes[0];
}

const TOOL_SOURCE: Record<ToolInfo['source'], string> = {
    workspace: 'Workspace',
    skill: 'Skill',
    controller: 'Harness',
    mcp: 'MCP',
};

const TOOL_CATEGORY: Record<ToolInfo['category'], { label: string; tone: string }> = {
    read: { label: 'Reads', tone: 'green' },
    edit: { label: 'Edits', tone: 'cyan' },
    execute: { label: 'Runs commands', tone: 'yellow' },
    mcp: { label: 'MCP tool', tone: 'magenta' },
    other: { label: 'Other', tone: 'chrome' },
};

/**
 * The tools of one mode or custom agent, as a run in it is given them. What the mode leaves out is listed greyed
 * after a divider, which is what makes Ask mode differ from Agent mode.
 */
function ToolsTable({ view }: { readonly view: Customizations }): React.ReactNode {
    const listing = view.toolListing;
    const [modeId, setModeId] = useState('');
    if (!listing.ok) {
        return (
            <p className="htp-text-muted" role="status">
                {listing.reason === 'no-model'
                    ? 'Pick a model to see what each mode is given: assembling the tools needs one.'
                    : `The tools could not be listed. ${listing.detail ?? ''}`}
            </p>
        );
    }
    const mode = listing.modes.find((candidate) => candidate.modeId === modeId) ?? defaultMode(listing.modes);
    if (!mode) {
        return <p className="htp-text-muted">There is no mode to list tools for.</p>;
    }
    return (
        <>
            <div className="htp-row htp-tools__filter">
                <label className="htp-text-muted" htmlFor="htp-tools-mode">
                    Mode or agent
                </label>
                <select
                    id="htp-tools-mode"
                    className="cyber-select cyber-select--sm"
                    value={mode.modeId}
                    onChange={(event) => setModeId(event.target.value)}
                >
                    {listing.modes.map((candidate) => (
                        <option key={candidate.modeId} value={candidate.modeId}>
                            {candidate.modeName} ({candidate.tools.length})
                        </option>
                    ))}
                </select>
                <span className="htp-text-muted">
                    {mode.tools.length} of {mode.tools.length + mode.excluded.length} tools; the greyed ones are left
                    out by this mode.
                </span>
            </div>
            <Table head={['Tool', 'What it does', 'Source', 'Permission']} className="htp-table--tools">
                {mode.tools.map((tool) => (
                    <ToolRow key={tool.name} tool={tool} />
                ))}
                {mode.excluded.length > 0 && (
                    <tr className="htp-tools__divider">
                        <td colSpan={4}>
                            Left out by {mode.modeName}: {mode.excluded.length} tools
                        </td>
                    </tr>
                )}
                {mode.excluded.map((tool) => (
                    <ToolRow key={tool.name} tool={tool} leftOut />
                ))}
            </Table>
        </>
    );
}

/** One tool of the table. A tool the mode leaves out is greyed, and says so. */
function ToolRow({ tool, leftOut }: { readonly tool: ToolInfo; readonly leftOut?: boolean }): React.ReactNode {
    return (
        <tr className={leftOut ? 'htp-tools__excluded' : undefined}>
            <td>
                <NameCell name={tool.name} detail={leftOut ? 'Left out by this mode' : undefined} />
            </td>
            <td className="htp-text-muted htp-truncate" title={tool.description}>
                {truncate(tool.description, 96)}
            </td>
            <td>
                <Badge tone={leftOut ? 'chrome' : 'cyan'}>{TOOL_SOURCE[tool.source]}</Badge>
            </td>
            <td>
                <div className="htp-row htp-row--wrap">
                    <Badge tone={TOOL_CATEGORY[tool.category].tone}>{TOOL_CATEGORY[tool.category].label}</Badge>
                    {tool.needsApproval && <Badge tone="yellow">Asks first</Badge>}
                </div>
            </td>
        </tr>
    );
}
interface FileTemplate {
    title: string;
    icon: string;
    /** Absolute paths to try, in order of preference; `NAME` is replaced by the chosen name. */
    targets: (context: { workspacePath?: string; copilotHome: string }) => string[];
    content: (name: string, target: string) => string;
    /** Asks for the name; templates without it have a fixed file name. */
    name?: { label: string; title: string; placeholder: string };
}

const TEMPLATES: FileTemplate[] = [
    {
        title: 'Instruction file (.instructions.md)',
        icon: 'file-text',
        name: {
            label: 'Name',
            title: 'New instruction file',
            placeholder: 'coding-style',
        },
        targets: ({ workspacePath }) =>
            workspacePath ? [`${workspacePath}/.github/instructions/NAME.instructions.md`] : [],
        content: () =>
            "---\napplyTo: '**'\n---\n\nDescribe what the agent should keep in mind for files that match the pattern.\n",
    },
    {
        title: 'AGENTS.md for this workspace',
        icon: 'file-text',
        targets: ({ workspacePath }) => (workspacePath ? [`${workspacePath}/AGENTS.md`] : []),
        content: () =>
            '# Project instructions\n\nDescribe the project, its conventions and the commands the agent should use.\n',
    },
    {
        title: 'Skill',
        icon: 'zap',
        name: {
            label: 'Skill name',
            title: 'New skill',
            placeholder: 'lowercase-letters-digits-and-hyphens',
        },
        targets: ({ workspacePath, copilotHome }) =>
            workspacePath ? [`${workspacePath}/.github/skills/NAME/SKILL.md`] : [`${copilotHome}/skills/NAME/SKILL.md`],
        content: (name) =>
            `---\nname: ${name}\ndescription: Describe what the skill does and when to use it.\n---\n\n# ${name}\n\n1. Describe the steps the agent should follow.\n`,
    },
    {
        title: 'Personal skill',
        icon: 'zap',
        name: {
            label: 'Skill name',
            title: 'New personal skill',
            placeholder: 'lowercase-letters-digits-and-hyphens',
        },
        targets: ({ copilotHome }) => [`${copilotHome}/skills/NAME/SKILL.md`],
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
        targets: ({ workspacePath, copilotHome }) =>
            workspacePath ? [`${workspacePath}/.github/agents/NAME.agent.md`] : [`${copilotHome}/agents/NAME.agent.md`],
        content: (name) =>
            `---\nname: ${name}\ndescription: Describe what this agent does and when to use it.\ntools: ['read', 'search']\n---\n\nDescribe the agent's role and the instructions it must follow.\n`,
    },
    {
        title: 'Hooks config',
        icon: 'signal',
        name: { label: 'File name', title: 'New hooks file', placeholder: 'my-hooks' },
        targets: ({ workspacePath, copilotHome }) =>
            workspacePath ? [`${workspacePath}/.github/hooks/NAME.json`] : [`${copilotHome}/hooks/NAME.json`],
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
        targets: ({ workspacePath, copilotHome }) => [
            `${workspacePath ?? ''}/.mcp.json`,
            `${copilotHome}/mcp-config.json`,
        ],
        content: () =>
            `${JSON.stringify({ mcpServers: { docs: { type: 'http', url: 'https://example.com/mcp', tools: ['*'] } } }, null, 4)}\n`,
    },
    {
        title: 'Language servers config',
        icon: 'bug',
        targets: ({ workspacePath, copilotHome }) => [
            `${workspacePath ?? ''}/.github/lsp.json`,
            `${copilotHome}/lsp-config.json`,
        ],
        // Written out by hand where the formatter of a project would not keep `JSON.stringify`: it puts an array
        // with one short entry over three lines.
        // A config of the workspace names the server where the project installed it, so it starts however the app
        // is launched; `workspaceFolder` means nothing in a personal config, which applies to every folder, so
        // that one names the command and relies on it being on the PATH.
        content: (_name, target) =>
            `{\n    "lspServers": {\n        "typescript": {\n            "command": ${JSON.stringify(
                /[/\\]\.github[/\\]lsp\.json$/.test(target)
                    ? '${workspaceFolder}/node_modules/.bin/typescript-language-server'
                    : 'typescript-language-server',
            )},\n            "args": ["--stdio"],\n            "fileExtensions": { ".ts": "typescript", ".tsx": "typescriptreact", ".js": "javascript" }\n        }\n    }\n}\n`,
    },
];

/**
 * Creates a customization file from a template in the first location that does not have it yet, then opens it.
 * Templates with a name to choose ask for it first, and give up when the user does.
 */
async function createFromTemplate(
    app: AppController,
    template: FileTemplate,
    context: { workspacePath?: string; copilotHome: string },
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
    const slug = (answer ?? 'item').toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
    const name = trimDashes(slug) || 'item';
    for (const candidate of template.targets(context)) {
        const path = candidate.replace('NAME', name);
        if (await app.api.pathExists(path)) {
            continue;
        }
        try {
            await app.api.createEntry(path, 'file');
            await app.api.writeFile(path, template.content(name, path));
            app.filesChanged();
            await app.api.refreshWorkspace(context.workspacePath).catch(() => undefined);
            await app.loadCustomizations(context.workspacePath);
            await app.revealFile(path, 1);
        } catch (error) {
            app.fail(error, 'Creating the file');
        }
        return;
    }
    app.toast('warning', `"${name}" already exists`, 'Choose another name.');
}

/** Everything the harness picked up for a workspace, and where it came from, one click away from editing. */
export function CustomizationsView({ app }: { readonly app: AppController }): React.ReactNode {
    const state = useStore(app.store);
    const [section, setSection] = useState<Section>('instructions');
    const view = state.customizations;
    const workspacePath = state.customizationsWorkspacePath;
    const home = state.runtime?.homeDir;
    const copilotHome = state.runtime?.copilotHome ?? '';
    const open = (path: string): void => void app.revealFile(path, 1);
    const reload = (): void => {
        void app.api
            .refreshWorkspace(workspacePath)
            .then(() => app.loadCustomizations(workspacePath))
            .then(() => app.toast('success', 'Customizations reloaded'))
            .catch((error: unknown) => app.fail(error, 'Reloading customizations'));
    };
    const props: ViewProps = { app, view: view ?? emptyView(), home, open };
    return (
        <div className="htp-view">
            <header className="htp-view__header">
                <h2 className="htp-view__title">Customizations</h2>
                <span className="htp-text-muted">
                    {workspacePath ? workspaceName(workspacePath) : 'Quick chats use personal customizations only'}
                </span>
                <span className="htp-grow" />
                <IconButton icon="refresh" label="Rescan customizations" onClick={reload} />
                <Dropdown
                    align="end"
                    triggerClass="cyber-btn cyber-btn--sm"
                    label={
                        <>
                            <Icon name="plus" size={14} /> New
                        </>
                    }
                >
                    {(close) =>
                        TEMPLATES.filter((template) => template.targets({ workspacePath, copilotHome }).length > 0).map(
                            (template) => (
                                <DropdownItem
                                    key={template.title}
                                    icon={template.icon}
                                    onSelect={() => {
                                        close();
                                        void createFromTemplate(app, template, { workspacePath, copilotHome });
                                    }}
                                >
                                    {template.title}
                                </DropdownItem>
                            ),
                        )
                    }
                </Dropdown>
            </header>
            <p className="htp-view__intro">
                Read from the Copilot, Claude and Codex locations in this workspace and in your home folder. Edit a file
                and the agent picks the change up on its next turn.
            </p>
            <div className="cyber-tabs htp-sections" role="tablist" aria-label="Customization types">
                {SECTIONS.map((entry) => (
                    <button
                        key={entry.id}
                        type="button"
                        role="tab"
                        aria-selected={section === entry.id}
                        className={`cyber-tab ${section === entry.id ? 'cyber-tab--active' : ''}`}
                        onClick={() => setSection(entry.id)}
                    >
                        {entry.label}
                        {view && <span className="cyber-tab__badge">{entry.count(view)}</span>}
                    </button>
                ))}
            </div>
            <div className="htp-view__body">
                {!view ? (
                    <p className="htp-text-muted">Loading…</p>
                ) : section === 'instructions' ? (
                    <InstructionsTable {...props} />
                ) : section === 'skills' ? (
                    <SkillsTable {...props} />
                ) : section === 'agents' ? (
                    <AgentsTable {...props} />
                ) : section === 'mcp' ? (
                    <McpTable {...props} />
                ) : section === 'hooks' ? (
                    <HooksTable {...props} />
                ) : section === 'tools' ? (
                    <ToolsTable view={view} />
                ) : (
                    <LspTable view={view} />
                )}
            </div>
        </div>
    );
}

function emptyView(): Customizations {
    return {
        workspacePath: '',
        instructions: [],
        skills: [],
        agents: [],
        mcpServers: [],
        lspServers: [],
        hooks: [],
        hookIssues: [],
        toolListing: { ok: false, reason: 'failed', detail: 'Loading…' },
    };
}
