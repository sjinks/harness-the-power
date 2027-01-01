import type { SubagentUsage, TokenBreakdown } from '../../../shared/token-usage';
import { truncate } from '../../lib/format';
import { Markdown } from '../Markdown';
import { Icon, Spinner } from '../ui';
import { Collapsible } from './Collapsible';

export function tokenSummary(usage?: TokenBreakdown): string {
    const counts: [number | undefined, string][] = [
        [usage?.promptTokens, 'input'],
        [usage?.completionTokens, 'output'],
        [usage?.cachedInputTokens, 'cached input'],
        [usage?.totalTokens, 'total'],
    ];

    return counts
        .filter(([count]) => typeof count === 'number')
        .map(([count, label]) => `${count?.toLocaleString()} ${label}`)
        .join(' · ');
}

function SubagentUsageList({ agents }: { readonly agents: SubagentUsage[] }): React.ReactNode {
    return (
        <ul>
            {agents.map((agent, index) => (
                <li key={index}>
                    {agent.name}
                    {agent.modelId && <> · {agent.modelId}</>} · {tokenSummary(agent.usage) || 'Usage unavailable'}
                    {agent.children.length > 0 && <SubagentUsageList agents={agent.children} />}
                </li>
            ))}
        </ul>
    );
}

export function SubagentCard({
    state,
    label,
    stats,
}: {
    readonly state: {
        agentType?: string;
        displayName?: string;
        modelId?: string;
        task: string;
        status: string;
        toolCalls?: { name: string; isError?: boolean }[];
        textDelta?: string;
        result?: string;
    };
    readonly label?: string;
    readonly stats?: SubagentUsage;
}): React.ReactNode {
    const name = state.displayName ?? (state.agentType === 'explore' ? 'Explorer' : state.agentType);
    const liveModelId = state.modelId?.trim();
    const modelId = liveModelId?.length ? liveModelId : stats?.modelId;
    const result = state.result ?? state.textDelta;
    const tokens = tokenSummary(stats?.usage);

    return (
        <Collapsible
            className="htp-subagent"
            summary={
                <>
                    {state.status === 'running' ? (
                        <Spinner />
                    ) : (
                        <Icon name={state.status === 'error' ? 'error' : 'check'} size={14} />
                    )}
                    <Icon name="users" size={14} />
                    <span className="htp-tool__name htp-truncate" title={name}>
                        {name}
                    </span>
                    {modelId && (
                        <span className="htp-subagent__model htp-text-muted htp-truncate" title={modelId}>
                            {modelId}
                        </span>
                    )}
                    <span className="htp-tool__summary">{truncate(state.task, 120)}</span>
                    {state.toolCalls && state.toolCalls.length > 0 && (
                        <span className="htp-text-muted">{state.toolCalls.length} tool calls</span>
                    )}
                    {label && <span className="htp-tool__status htp-text-muted">{label}</span>}
                </>
            }
        >
            {state.task && (
                <div className="htp-tool__block">
                    <div className="htp-tool__label">Task</div>
                    <pre className="htp-pre">{state.task}</pre>
                </div>
            )}
            {state.toolCalls && state.toolCalls.length > 0 && (
                <ul className="htp-pre htp-pre--scroll htp-subagent__tools" role="list">
                    {state.toolCalls.map((call, index) => (
                        <li key={index}>
                            {call.isError ? '✗' : '✓'} {call.name}
                        </li>
                    ))}
                </ul>
            )}
            {tokens || stats?.children.length ? (
                <div className="htp-tool__block">
                    <div className="htp-tool__label">Tokens</div>
                    {tokens && <div>{tokens}</div>}
                    {!!stats?.children.length && <SubagentUsageList agents={stats.children} />}
                </div>
            ) : null}
            {result && <Markdown text={result} />}
        </Collapsible>
    );
}
