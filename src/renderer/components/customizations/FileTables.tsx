import type { AgentInfo, Customizations, InstructionFileInfo, SkillInfo } from '../../../shared/protocol';
import { sortByScopeAndName } from './catalog';
import { Badge, EnabledCell, FileLink, NameCell, ScopeBadge, Table, type ViewProps } from './TablePrimitives';

const ACTIVATION_LABELS: Record<InstructionFileInfo['activation'], string> = {
    always: 'Applied to every request',
    nested: 'Loaded when the agent works in its folder',
    matching: 'Loaded for matching files',
    manual: 'On demand',
};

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

export function InstructionsTable({ app, view, home, open }: ViewProps): React.ReactNode {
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

export function SkillsTable({ app, view, home, open }: ViewProps): React.ReactNode {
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

export function AgentsTable({ app, view, home, open }: ViewProps): React.ReactNode {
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

export function PersonalitiesTable({ view, home, open }: ViewProps): React.ReactNode {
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
