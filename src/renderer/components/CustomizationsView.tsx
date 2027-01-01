import { type ReactNode, useId, useState } from 'react';
import type {
    AgentInfo,
    CustomizationToggle,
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
import type { ModelRouterDefinition } from '../../shared/model-router';
import { ModelRouterEditor } from './ModelRouterEditor';
import { Dropdown, DropdownItem, Icon, IconButton } from './ui';

type Section = 'instructions' | 'skills' | 'agents' | 'personalities' | 'routers' | 'mcp' | 'lsp' | 'hooks' | 'tools';
type Scope = 'user' | 'workspace' | 'builtin';
interface ScopedName {
    scope: Scope;
    name: string;
}

function compareNames(left: { name: string }, right: { name: string }): number {
    return left.name.localeCompare(right.name);
}

function sortByScopeAndName<T extends ScopedName>(items: readonly T[], scopes: readonly Scope[]): T[] {
    return items.toSorted(
        (left, right) => scopes.indexOf(left.scope) - scopes.indexOf(right.scope) || compareNames(left, right),
    );
}

const HOOK_SCOPES: readonly HookInfo['source'][] = ['policy', 'user', 'workspace', 'agent'];

interface RouterEditorSession {
    router: ModelRouterDefinition | null;
    key: number;
}

/** The mode the tab opens on: the one new sessions start in, else the first there is. */
function defaultMode(modes: ToolModeInfo[]): ToolModeInfo | undefined {
    return modes.find((mode) => mode.isDefault) ?? modes[0];
}

const SECTIONS: { id: Section; label: string; count: (view: Customizations) => number }[] = [
    { id: 'instructions', label: 'Instructions', count: (view) => view.instructions.length },
    {
        id: 'skills',
        label: 'Skills',
        count: (view) =>
            view.mcpServers.reduce((total, server) => total + (server.skills?.length ?? 0), view.skills.length),
    },
    { id: 'agents', label: 'Agents', count: (view) => view.agents.length },
    { id: 'personalities', label: 'Personalities', count: (view) => view.personalities.length },
    { id: 'routers', label: 'Model Routers', count: (view) => view.modelRouters.length },
    { id: 'mcp', label: 'MCP servers', count: (view) => view.mcpServers.length },
    { id: 'lsp', label: 'Language servers', count: (view) => view.lspServers.length },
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
    authenticating: { label: 'Signing in', tone: 'yellow' },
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
    return /[tT][rR][uU][sS][tT]/u.test(server.error ?? '');
}

function mcpStatus(server: McpServerInfo): { tone: string; label: string } {
    if (server.disabledByUser) {
        return { tone: 'chrome', label: 'Disabled' };
    }

    if (waitsForTrust(server)) {
        return { tone: 'yellow', label: 'Waiting for trust' };
    }

    return MCP_STATUS[server.status];
}

function lspStatus(server: LspServerInfo): { tone: string; label: string } {
    if (!server.disabledByUser && waitsForTrust(server)) {
        return { tone: 'yellow', label: 'Waiting for trust' };
    }

    if (server.enabled) {
        return LSP_STATUS[server.status];
    }

    return { tone: 'chrome', label: 'Disabled' };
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
        <span className="htp-cell">
            <span className="htp-truncate" title={name}>
                {name}
            </span>
            {detail && (
                <span className="htp-text-muted htp-cell__detail" title={detail}>
                    {truncate(detail, 160)}
                </span>
            )}
        </span>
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

function ModelRoutersTable({
    view,
    home,
    open,
    onCreate,
    onEdit,
}: ViewProps & {
    readonly onCreate: () => void;
    readonly onEdit: (router: ModelRouterDefinition) => void;
}): React.ReactNode {
    const routers = view.modelRouters.toSorted((left, right) => left.displayName.localeCompare(right.displayName));

    return (
        <>
            <p className="htp-text-muted">
                Personal fixed-route profiles from <code>~/.agents/model-routers/</code> and the Copilot home's
                <code> model-routers/</code> folder. Editing a file affects new selections, not an existing fixed
                session.
            </p>
            <button type="button" className="cyber-btn cyber-btn--sm" onClick={onCreate}>
                <Icon name="plus" size={14} /> New model router
            </button>
            {routers.length === 0 && <p className="htp-text-muted">No valid model routers discovered.</p>}
            {routers.length > 0 && (
                <Table head={['Router', 'Routes', 'Path']}>
                    {routers.map((router) => (
                        <tr key={router.id}>
                            <td>
                                <button type="button" className="htp-router-link" onClick={() => onEdit(router)}>
                                    <NameCell name={router.displayName} detail={router.description ?? router.id} />
                                </button>
                            </td>
                            <td>{router.routes.length}</td>
                            <td>
                                <FileLink path={router.path} home={home} onOpen={open} />
                            </td>
                        </tr>
                    ))}
                </Table>
            )}
            {view.modelRouterIssues.length > 0 && (
                <>
                    <h3>Model router diagnostics</h3>
                    <Table head={['Path', 'Diagnostic']}>
                        {view.modelRouterIssues.map((issue, index) => (
                            <tr key={`${issue.path}:${index}`}>
                                <td>
                                    <FileLink path={issue.path} home={home} onOpen={open} />
                                </td>
                                <td className="cyber-text-yellow">
                                    {[issue.routeName, issue.modelId, issue.message].filter(Boolean).join(' · ')}
                                </td>
                            </tr>
                        ))}
                    </Table>
                </>
            )}
        </>
    );
}

function EnabledCell({
    app,
    workspacePath,
    item,
    name,
    locked = false,
}: {
    readonly app: AppController;
    readonly workspacePath: string;
    readonly item: CustomizationToggle;
    readonly name: string;
    readonly locked?: boolean;
}): React.ReactNode {
    const [pending, setPending] = useState<boolean>();
    const setEnabled = async (enabled: boolean): Promise<void> => {
        if (!item.toggleId) {
            return;
        }

        setPending(enabled);

        try {
            await app.api.setCustomizationEnabled(workspacePath, item.toggleId, enabled);
            await app.loadCustomizations();
        } catch (error) {
            app.fail(error, 'Saving customization');
        } finally {
            setPending(undefined);
        }
    };

    return (
        <td className="htp-customization-enabled">
            <label className="cyber-checkbox">
                <input
                    type="checkbox"
                    aria-label={`Enable ${name}`}
                    checked={pending ?? (!item.disabledByUser && !locked)}
                    disabled={pending !== undefined || locked || !item.toggleId}
                    onChange={(event) => {
                        void setEnabled(event.currentTarget.checked);
                    }}
                />
                <span className="cyber-checkbox__box" aria-hidden="true" />
            </label>
        </td>
    );
}

function instructionStatus(file: Customizations['instructions'][number]): React.ReactNode {
    if (file.disabledByUser) {
        return <Badge tone="chrome">Disabled</Badge>;
    }

    if (file.error) {
        return (
            <Badge tone="magenta" title={file.error}>
                Invalid
            </Badge>
        );
    }

    return <Badge tone="chrome">{ACTIVATION_LABELS[file.activation]}</Badge>;
}

function skillStatus(skill: SkillInfo): React.ReactNode {
    if (skill.disabledByUser) {
        return <Badge tone="chrome">Disabled</Badge>;
    }

    if (skill.error) {
        return (
            <Badge tone="magenta" title={skill.error}>
                Invalid
            </Badge>
        );
    }

    if (skill.shadowed) {
        return (
            <Badge tone="chrome" title="A workspace skill with the same name takes precedence.">
                Shadowed
            </Badge>
        );
    }

    let label = 'Available';

    if (!skill.userInvocable) {
        label = 'Model only';
    } else if (skill.disableModelInvocation) {
        label = 'Slash command only';
    }

    return <Badge tone="green">{label}</Badge>;
}

function agentStatus(agent: AgentInfo): React.ReactNode {
    if (agent.disabledByUser) {
        return <Badge tone="chrome">Disabled</Badge>;
    }

    if (agent.error) {
        return (
            <Badge tone="magenta" title={agent.error}>
                Invalid
            </Badge>
        );
    }

    let label = 'Agent and subagent';

    if (!agent.userInvocable) {
        label = 'Subagent only';
    } else if (agent.disableModelInvocation) {
        label = 'Agent only';
    }

    return <Badge tone="green">{label}</Badge>;
}

function hookStatus(hook: HookInfo): React.ReactNode {
    if (hook.enabled) {
        return <Badge tone="green">Runs</Badge>;
    }

    if (waitsForTrust({ error: hook.error })) {
        return (
            <Badge tone="yellow" title={hook.error}>
                Waiting for trust
            </Badge>
        );
    }

    return (
        <Badge tone="chrome" title={hook.error}>
            Disabled
        </Badge>
    );
}

function InstructionsTable({ app, view, home, open }: ViewProps): React.ReactNode {
    return (
        <Table head={['Enabled', 'File', 'Scope', 'Activation', 'Path']}>
            {sortByScopeAndName(view.instructions, ['user', 'workspace']).map((file) => (
                <tr key={file.path}>
                    <EnabledCell app={app} workspacePath={view.workspacePath} item={file} name={file.relativePath} />
                    <td>
                        <NameCell name={file.name} detail={file.description ?? file.applyTo?.join(', ')} />
                    </td>
                    <td>
                        <ScopeBadge scope={file.scope} />
                    </td>
                    <td>{instructionStatus(file)}</td>
                    <td>
                        <FileLink path={file.path} home={home} onOpen={open} />
                    </td>
                </tr>
            ))}
        </Table>
    );
}

function SkillsTable({ app, view, home, open }: ViewProps): React.ReactNode {
    return (
        <Table head={['Enabled', 'Skill', 'Source', 'Status', 'Path or URI']}>
            {sortByScopeAndName(view.skills, ['workspace', 'user']).map((skill) => (
                <tr key={skill.path}>
                    <EnabledCell app={app} workspacePath={view.workspacePath} item={skill} name={skill.name} />
                    <td>
                        <NameCell name={skill.name} detail={skill.description} />
                    </td>
                    <td>
                        <ScopeBadge scope={skill.scope} />
                    </td>
                    <td>{skillStatus(skill)}</td>
                    <td>
                        <FileLink path={`${skill.path}/SKILL.md`} home={home} onOpen={open} />
                    </td>
                </tr>
            ))}
            {sortByScopeAndName(view.mcpServers, ['workspace', 'user']).flatMap((server) =>
                (server.skills ?? []).map((skill) => (
                    <tr key={JSON.stringify([server.name, skill.uri])}>
                        <td />
                        <td>
                            <NameCell name={skill.name} detail={skill.description} />
                        </td>
                        <td title={`${server.scope} MCP server`}>MCP · {server.name}</td>
                        <td>
                            {skill.verifiable ? (
                                <Badge tone="cyan">Approval required</Badge>
                            ) : (
                                <Badge tone="yellow" title="The server does not publish a verifiable file manifest.">
                                    Unavailable
                                </Badge>
                            )}
                        </td>
                        <td>
                            <span className="htp-truncate" title={skill.uri}>
                                {skill.uri}
                            </span>
                        </td>
                    </tr>
                )),
            )}
        </Table>
    );
}

function AgentsTable({ app, view, home, open }: ViewProps): React.ReactNode {
    return (
        <Table head={['Enabled', 'Agent', 'Scope', 'Available as', 'Path']}>
            {sortByScopeAndName(view.agents, ['workspace', 'user']).map((agent) => (
                <tr key={agent.path}>
                    <EnabledCell app={app} workspacePath={view.workspacePath} item={agent} name={agent.name} />
                    <td>
                        <NameCell
                            name={agent.name}
                            detail={[
                                agent.description,
                                agent.model ? `model: ${agent.model.join(', ')}` : undefined,
                                agent.hooks ? `hooks: ${agent.hooks.join(', ')}` : undefined,
                            ]
                                .filter(Boolean)
                                .join(' · ')}
                        />
                        {agent.handoffWarnings?.map((warning, index) => (
                            <div key={`${index}:${warning}`} className="htp-text-muted">
                                {warning}
                            </div>
                        ))}
                    </td>
                    <td>
                        <ScopeBadge scope={agent.scope} />
                    </td>
                    <td>{agentStatus(agent)}</td>
                    <td>
                        <FileLink path={agent.path} home={home} onOpen={open} />
                    </td>
                </tr>
            ))}
        </Table>
    );
}

function PersonalitiesTable({ view, home, open }: ViewProps): React.ReactNode {
    if (view.personalities.length === 0) {
        return <p className="htp-text-muted">Use New → Personality to create a personality.</p>;
    }

    return (
        <Table head={['Personality', 'Scope', 'Path']}>
            {sortByScopeAndName(view.personalities, ['workspace', 'user']).map((personality) => (
                <tr key={personality.id}>
                    <td>
                        <NameCell name={personality.name} detail={personality.description} />
                    </td>
                    <td>
                        <ScopeBadge scope={personality.scope} />
                    </td>
                    <td>
                        <FileLink path={personality.path} home={home} onOpen={open} />
                    </td>
                </tr>
            ))}
        </Table>
    );
}

function McpActions({
    app,
    workspacePath,
    server,
}: Readonly<{ app: ViewProps['app']; workspacePath?: string; server: McpServerInfo }>): React.ReactNode {
    if (!server.enabled) {
        return null;
    }

    const action = server.status === 'stopped' || server.status === 'error' ? 'start' : 'stop';

    return (
        <>
            {server.status === 'needs-auth' && (
                <button
                    type="button"
                    className="cyber-btn cyber-btn--ghost cyber-btn--sm"
                    onClick={() => {
                        app.changeMcpServer(server.name, 'sign-in', workspacePath).catch((error: unknown) =>
                            app.fail(error, 'Signing in to MCP'),
                        );
                    }}
                >
                    Sign in
                </button>
            )}
            <button
                type="button"
                className="cyber-btn cyber-btn--ghost cyber-btn--sm"
                onClick={() => {
                    app.changeMcpServer(server.name, action, workspacePath).catch((error: unknown) =>
                        app.fail(error, 'Changing MCP server status'),
                    );
                }}
            >
                {action === 'start' ? 'Start' : 'Stop'}
            </button>
        </>
    );
}

function McpTable({ app, view, home, open }: ViewProps): React.ReactNode {
    return (
        <Table head={['Enabled', 'Server', 'Scope', 'Status', 'Transport', 'Config']}>
            {sortByScopeAndName(view.mcpServers, ['user', 'workspace']).map((server) => (
                <tr key={`${server.scope}:${server.name}`}>
                    <EnabledCell
                        app={app}
                        workspacePath={view.workspacePath}
                        item={server}
                        name={server.name}
                        locked={!server.enabled && !server.disabledByUser && !waitsForTrust(server)}
                    />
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
                            <Badge tone={mcpStatus(server).tone} title={server.error}>
                                {mcpStatus(server).label}
                            </Badge>
                            <McpActions app={app} workspacePath={view.workspacePath || undefined} server={server} />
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

function LspTable({ app, view, home, open }: ViewProps): React.ReactNode {
    return (
        <Table head={['Enabled', 'Server', 'Scope', 'Status', 'Command', 'Extensions', 'Config']}>
            {sortByScopeAndName(view.lspServers, ['user', 'workspace', 'builtin']).map((server) => (
                <tr key={server.name}>
                    <EnabledCell
                        app={app}
                        workspacePath={view.workspacePath}
                        item={server}
                        name={server.name}
                        locked={!server.enabled && !server.disabledByUser && !waitsForTrust(server)}
                    />
                    <td>
                        <NameCell name={server.name} />
                    </td>
                    <td>
                        <ScopeBadge scope={server.scope} />
                    </td>
                    <td>
                        <Badge tone={lspStatus(server).tone} title={server.error}>
                            {lspStatus(server).label}
                        </Badge>
                    </td>
                    <td className="htp-text-muted htp-truncate" title={server.command}>
                        {[server.command, ...(server.args ?? [])].filter(Boolean).join(' ') || '—'}
                    </td>
                    <td className="htp-text-muted htp-truncate" title={Object.keys(server.fileExtensions).join(', ')}>
                        {Object.keys(server.fileExtensions).join(' ') ||
                            (server.scope === 'builtin' ? 'Built-in file types' : '')}
                    </td>
                    <td>{server.sourceFile && <FileLink path={server.sourceFile} home={home} onOpen={open} />}</td>
                </tr>
            ))}
        </Table>
    );
}

/** Where a hook comes from, and whose it is when a custom agent declares it. */
function HookScope({ hook }: { readonly hook: HookInfo }): React.ReactNode {
    let tone;

    if (hook.source === 'workspace') {
        tone = 'cyan';
    } else if (hook.source === 'policy') {
        tone = 'magenta';
    } else {
        tone = 'chrome';
    }

    return (
        <Badge tone={tone} title={hook.agent ? `Declared in the front matter of ${hook.agent.name}` : undefined}>
            {hook.source === 'agent' ? `agent: ${hook.agent?.name ?? ''}` : hook.source}
        </Badge>
    );
}

function HooksTable({ app, view, home, open }: ViewProps): React.ReactNode {
    const hooks = view.hooks.toSorted(
        (left, right) =>
            HOOK_SCOPES.indexOf(left.source) - HOOK_SCOPES.indexOf(right.source) ||
            (left.agent?.name ?? '').localeCompare(right.agent?.name ?? '') ||
            left.event.localeCompare(right.event),
    );

    return (
        <>
            <Table head={['Enabled', 'Event', 'Scope', 'What runs', 'Matcher', 'Status', 'Source']}>
                {hooks.map((hook) => (
                    <tr key={hook.toggleId ?? `${hook.source}:${hook.sourceFile}:${hook.event}:${hook.summary}`}>
                        <EnabledCell
                            app={app}
                            workspacePath={view.workspacePath}
                            item={hook}
                            name={`${hook.event} hook ${hook.summary}`}
                            locked={!hook.enabled && !hook.disabledByUser && !waitsForTrust(hook)}
                        />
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
                        <td>{hookStatus(hook)}</td>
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

/** One tool of the table. A tool the mode leaves out is greyed, and says so. */
function ToolRow({ tool, leftOut }: { readonly tool: ToolInfo; readonly leftOut?: boolean }): React.ReactNode {
    return (
        <tr className={leftOut ? 'htp-tools__excluded' : undefined}>
            <td>
                <NameCell name={tool.name} detail={leftOut ? 'Left out by this mode' : undefined} />
            </td>
            <td className="htp-text-muted">{tool.description}</td>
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
                The tools could not be listed. {listing.detail}
            </p>
        );
    }

    const mode = listing.modes.find((candidate) => candidate.modeId === modeId) ?? defaultMode(listing.modes);

    if (!mode) {
        return <p className="htp-text-muted">There is no mode to list tools for.</p>;
    }

    return (
        <div className="htp-tools">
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
                            {candidate.modeName}{' '}
                            {candidate.routingOnly ? '(router, no tools)' : `(${candidate.tools.length})`}
                        </option>
                    ))}
                </select>
                <span className="htp-text-muted">
                    {mode.routingOnly && `${mode.modeName} switches to the selected agent before it uses tools.`}
                    {mode.listingFailed && 'Could not load tools for this agent.'}
                    {!mode.routingOnly &&
                        !mode.listingFailed &&
                        `${mode.tools.length} of ${mode.tools.length + mode.excluded.length} tools; the greyed ones are left out by this mode.`}
                </span>
            </div>
            {!mode.routingOnly && !mode.listingFailed && (
                <Table head={['Tool', 'What it does', 'Source', 'Permission']} className="htp-table--tools">
                    {mode.tools.toSorted(compareNames).map((tool) => (
                        <ToolRow key={tool.name} tool={tool} />
                    ))}
                    {mode.excluded.length > 0 && (
                        <tr className="htp-tools__divider">
                            <td colSpan={4}>
                                Left out by {mode.modeName}: {mode.excluded.length} tools
                            </td>
                        </tr>
                    )}
                    {mode.excluded.toSorted(compareNames).map((tool) => (
                        <ToolRow key={tool.name} tool={tool} leftOut />
                    ))}
                </Table>
            )}
        </div>
    );
}

type CreationScope = 'global' | 'workspace';

interface FileTemplate {
    title: string;
    icon: string;
    /** Paths relative to each scope's root; `NAME` is replaced by the chosen name. */
    paths: Record<CreationScope, string>;
    content: (name: string, scope: CreationScope) => string;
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

/**
 * Creates a customization file from a template in the selected scope, then opens it.
 * Templates with a name to choose ask for it first, and give up when the user does.
 */
async function createFromTemplate(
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

function emptyView(): Customizations {
    return {
        workspacePath: '',
        instructions: [],
        skills: [],
        agents: [],
        personalities: [],
        modelRouters: [],
        modelRouterIssues: [],
        mcpServers: [],
        lspServers: [],
        hooks: [],
        hookIssues: [],
        toolListing: { ok: false, reason: 'failed', detail: 'Loading…' },
    };
}

/** Everything the harness picked up for a workspace, and where it came from, one click away from editing. */
export function CustomizationsView({ app }: { readonly app: AppController }): React.ReactNode {
    const state = useStore(app.store);
    const [section, setSection] = useState<Section>('instructions');
    const tabsId = useId();
    const [preferredScope, setPreferredScope] = useState<CreationScope>('workspace');
    const [routerEditor, setRouterEditor] = useState<RouterEditorSession>();
    const view = state.customizations;
    const workspacePath = state.customizationsWorkspacePath;
    const home = state.runtime?.homeDir;
    const scope = workspacePath ? preferredScope : 'global';
    const creationRoot = scope === 'workspace' ? workspacePath : state.runtime?.dataDir;
    const open = (path: string): void => {
        void app.revealFile(path, 1);
    };
    const reload = (): void => {
        void app
            .refreshWorkspaceCustomizations(workspacePath)
            .then(() => app.toast('success', 'Customizations reloaded'))
            .catch((error: unknown) => app.fail(error, 'Reloading customizations'));
    };
    const props: ViewProps = { app, view: view ?? emptyView(), home, open };

    function editRouter(router: ModelRouterDefinition | null): void {
        setRouterEditor((current) => ({ router, key: (current?.key ?? 0) + 1 }));
    }

    function createRouter(): void {
        setSection('routers');
        editRouter(null);
    }

    function routerSaved(path: string): void {
        setRouterEditor((current) => (current === routerEditor ? undefined : current));
        app.filesChanged();
        app.toast('success', 'Model router saved', path);
        void app
            .refreshWorkspaceCustomizations(workspacePath, { force: false })
            .catch((error: unknown) => app.fail(error, 'Router saved; refreshing customizations'));
    }

    function renderRouters(): React.ReactNode {
        if (routerEditor !== undefined) {
            return (
                <ModelRouterEditor
                    key={routerEditor.key}
                    app={app}
                    router={routerEditor.router}
                    onSaved={routerSaved}
                    onCancel={() => setRouterEditor(undefined)}
                />
            );
        }

        return (
            <ModelRoutersTable
                {...props}
                view={{ ...props.view, modelRouterIssues: state.modelRouterIssues ?? props.view.modelRouterIssues }}
                onCreate={createRouter}
                onEdit={editRouter}
            />
        );
    }

    function renderSection(): React.ReactNode {
        if (!view) {
            return <p className="htp-text-muted">Loading…</p>;
        }

        switch (section) {
            case 'instructions':
                return <InstructionsTable {...props} />;
            case 'skills':
                return <SkillsTable {...props} />;
            case 'agents':
                return <AgentsTable {...props} />;
            case 'personalities':
                return <PersonalitiesTable {...props} />;
            case 'routers':
                return null;
            case 'mcp':
                return <McpTable {...props} />;
            case 'hooks':
                return <HooksTable {...props} />;
            case 'tools':
                return <ToolsTable view={view} />;
            default:
                return <LspTable {...props} />;
        }
    }

    return (
        <div className="htp-view">
            <header className="htp-view__header">
                <h2 className="htp-view__title">Customizations</h2>
                <span className="htp-text-muted">
                    {workspacePath ? workspaceName(workspacePath) : 'Quick chats use personal customizations only'}
                </span>
                <span className="htp-grow" />
                <IconButton icon="refresh" label="Rescan customizations" onClick={reload} />
                <select
                    aria-label="New customization scope"
                    className="cyber-select cyber-select--sm"
                    value={scope}
                    onChange={(event) => setPreferredScope(event.target.value === 'global' ? 'global' : 'workspace')}
                >
                    {workspacePath && <option value="workspace">Workspace</option>}
                    <option value="global">Global</option>
                </select>
                <Dropdown
                    align="end"
                    triggerClass="cyber-btn cyber-btn--sm"
                    label={
                        <>
                            <Icon name="plus" size={14} /> New
                        </>
                    }
                >
                    {(close) => (
                        <>
                            <DropdownItem
                                icon="git-branch"
                                onSelect={() => {
                                    close();
                                    createRouter();
                                }}
                            >
                                Model router (personal)
                            </DropdownItem>
                            {creationRoot &&
                                TEMPLATES.map((template) => (
                                    <DropdownItem
                                        key={template.title}
                                        icon={template.icon}
                                        onSelect={() => {
                                            close();
                                            void createFromTemplate(app, template, {
                                                root: creationRoot,
                                                scope,
                                                workspacePath,
                                            });
                                        }}
                                    >
                                        {template.title}
                                    </DropdownItem>
                                ))}
                        </>
                    )}
                </Dropdown>
            </header>
            <p className="htp-view__intro">Changes apply on the agent’s next turn.</p>
            <div
                className="cyber-tabs htp-sections"
                role="tablist"
                aria-label="Customization types"
                onKeyDown={(event) => {
                    const current = SECTIONS.findIndex((entry) => entry.id === section);
                    const last = SECTIONS.length - 1;
                    let next: number;

                    switch (event.key) {
                        case 'ArrowLeft':
                            next = current === 0 ? last : current - 1;
                            break;
                        case 'ArrowRight':
                            next = current === last ? 0 : current + 1;
                            break;
                        case 'Home':
                            next = 0;
                            break;
                        case 'End':
                            next = last;
                            break;
                        default:
                            return;
                    }

                    event.preventDefault();
                    setSection(SECTIONS[next].id);
                    const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
                    tabs.at(next)?.focus();
                }}
            >
                {SECTIONS.map((entry) => (
                    <button
                        key={entry.id}
                        id={`${tabsId}-${entry.id}-tab`}
                        type="button"
                        role="tab"
                        aria-selected={section === entry.id}
                        aria-controls={`${tabsId}-${entry.id}-panel`}
                        tabIndex={section === entry.id ? 0 : -1}
                        className={`cyber-tab ${section === entry.id ? 'cyber-tab--active' : ''}`}
                        onClick={() => setSection(entry.id)}
                    >
                        {entry.label}
                        {view && <span className="cyber-tab__badge">{entry.count(view)}</span>}
                    </button>
                ))}
            </div>
            {SECTIONS.map(({ id }) => (
                <div
                    key={id}
                    id={`${tabsId}-${id}-panel`}
                    className="htp-view__body"
                    role="tabpanel"
                    aria-labelledby={`${tabsId}-${id}-tab`}
                    hidden={section !== id}
                    tabIndex={0}
                >
                    {/* Keep the router editor mounted so switching sections never discards its draft. */}
                    {id === 'routers' && view ? <div>{renderRouters()}</div> : section === id && renderSection()}
                </div>
            ))}
        </div>
    );
}
