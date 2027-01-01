import type { HookInfo } from '../../../shared/protocol';
import { homeRelative } from '../../lib/format';
import { waitsForTrust } from './server-status';
import { Badge, EnabledCell, FileLink, NameCell, Table, type ViewProps } from './TablePrimitives';

const HOOK_SCOPES: readonly HookInfo['source'][] = ['policy', 'user', 'workspace', 'agent'];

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

export function HooksTable({ app, view, home, open }: ViewProps): React.ReactNode {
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
