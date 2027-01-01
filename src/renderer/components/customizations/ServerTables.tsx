import type { McpServerInfo } from '../../../shared/protocol';
import { truncate } from '../../lib/format';
import { sortByScopeAndName } from './catalog';
import { lspStatus, mcpStatus, waitsForTrust } from './server-status';
import { Badge, EnabledCell, FileLink, NameCell, ScopeBadge, Table, type ViewProps } from './TablePrimitives';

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

export function McpTable({ app, view, home, open }: ViewProps): React.ReactNode {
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

export function LspTable({ app, view, home, open }: ViewProps): React.ReactNode {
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
