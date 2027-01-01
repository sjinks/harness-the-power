import {
    type ReactNode,
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
} from 'react';
import type { MastraDBMessage, MastraMessagePart } from '@mastra/client-js';
import type { PermissionPolicyView } from '../../shared/protocol';
import type { HandoffOffer } from '../../shared/handoff';
import { currentRunStop, orderRunTimeline } from '../../shared/run-status';
import { EXTERNAL_FILE_TOOLS } from '../../shared/external-file-tools';
import { MCP_SKILL_TOOL } from '../../shared/mcp-skills';
import { fileLinkLocation, parseFileLink, resolveFileLinkPath } from '../../shared/file-links';
import type { SubagentUsage, TokenBreakdown } from '../../shared/token-usage';
import type { DisplayState, SessionConnection, SessionViewState } from '../hooks/useSession';
import { installChatCopy } from '../lib/chat-copy';
import { errorMessage, truncate } from '../lib/format';
import { isUserMessage, userMessageImages, userMessageTextParts } from '../lib/messages';
import type { AppController } from '../state/controller';
import { RunStopNotice, RunStops, type SessionActionGuard } from './RunStops';
import { Markdown } from './Markdown';
import { Alert, Badge, Icon, IconButton, Spinner } from './ui';

const TOOL_ICONS: Record<string, string> = {
    view: 'file-text',
    read_file: 'file-text',
    find_files: 'folder-open',
    list_files: 'folder-open',
    search_content: 'search',
    grep: 'search',
    write_file: 'edit',
    edit_file: 'edit',
    delete_path: 'delete',
    file_info: 'info',
    file_stat: 'info',
    execute_command: 'terminal',
    get_process_output: 'terminal',
    kill_process: 'stop',
    lsp_inspect: 'bug',
    lsp_diagnostics: 'bug',
    skill: 'zap',
    skill_read: 'zap',
    skill_search: 'zap',
    ask_user: 'help',
    submit_plan: 'file-text',
    subagent: 'users',
    task_write: 'check',
    task_update: 'check',
    task_complete: 'check',
    task_check: 'check',
    apply_patch: 'edit',
    execute_typescript: 'code',
};

const RESULT_LIMIT = 4000;
const MESSAGE_TIME = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' });
const MESSAGE_TIME_DETAIL = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'long' });

type Invocation = Extract<MastraMessagePart, { type: 'tool-invocation' }>['toolInvocation'];
type ReasoningPart = Extract<MastraMessagePart, { type: 'reasoning' }>;
type ActiveSubagents = DisplayState['activeSubagents'];

function reasoningText(part: Partial<ReasoningPart>): string | undefined {
    return part.reasoning?.trim()
        ? part.reasoning
        : part.details?.flatMap((detail) => (detail.type === 'text' ? [detail.text] : [])).join('');
}

function toolCallIdOf(invocation: Partial<Invocation>): string {
    return invocation.toolCallId ?? '';
}

function delegationArgs(invocation: Invocation): { agentType: string; task: string } | undefined {
    const args = invocation.args as { agentType?: unknown; task?: unknown } | undefined;

    if (invocation.toolName === 'subagent' && typeof args?.agentType === 'string') {
        return { agentType: args.agentType, task: typeof args.task === 'string' ? args.task : '' };
    }

    return undefined;
}

function tokenSummary(usage?: TokenBreakdown): string {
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

function toolIcon(name: string): string {
    return TOOL_ICONS[name] ?? (name.includes('_') ? 'api' : 'code');
}

function textOf(value: unknown): string {
    if (value === undefined || value === null) {
        return '';
    }

    if (typeof value === 'string') {
        return value;
    }

    if (typeof value === 'object') {
        const record = value as Record<string, unknown>;

        for (const key of ['content', 'output', 'text', 'message', 'stdout', 'error']) {
            if (typeof record[key] === 'string') {
                return record[key];
            }
        }
    }

    return JSON.stringify(value, null, 2);
}

/** One-line summary of a tool call: the path, command or query it is about. */
function toolSummary(toolName: string, args: unknown): string {
    const record = typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {};

    if (typeof record.command === 'string') {
        return truncate(record.command, 140);
    }

    if (typeof record.patch === 'string') {
        const files = record.patch
            .split('\n')
            .filter((line) => line.startsWith('*** '))
            .slice(0, 4);

        return files.map((line) => line.replace(/^\*\*\* (Add|Update|Delete) File: /u, '$1 ')).join(', ');
    }

    for (const key of ['path', 'file', 'filePath', 'name', 'skillName', 'agentType', 'pattern', 'query', 'question']) {
        if (typeof record[key] === 'string') {
            return truncate(record[key], 140);
        }
    }

    if (Array.isArray(record.paths)) {
        return truncate(record.paths.join(', '), 140);
    }

    if (typeof record.task === 'string') {
        return truncate(record.task, 140);
    }

    return '';
}

function statusLabel(
    state: Invocation['state'],
    isError?: boolean,
): { label: string; running: boolean; failed: boolean } {
    switch (state) {
        case 'partial-call':
            return { label: 'Preparing', running: true, failed: false };
        case 'call':
            return { label: 'Running', running: true, failed: false };
        case 'approval-requested':
            return { label: 'Waiting for approval', running: true, failed: false };
        case 'approval-responded':
            return { label: 'Running', running: true, failed: false };
        case 'output-denied':
            return { label: 'Skipped', running: false, failed: false };
        case 'output-error':
            return { label: 'Failed', running: false, failed: true };
        default:
            return { label: isError ? 'Failed' : 'Done', running: false, failed: Boolean(isError) };
    }
}

function Collapsible({
    summary,
    children,
    className,
    defaultOpen = false,
}: {
    readonly summary: ReactNode;
    readonly children?: ReactNode;
    readonly className?: string;
    readonly defaultOpen?: boolean;
}): React.ReactNode {
    const [open, setOpen] = useState(defaultOpen);

    return (
        <div className={`htp-collapsible ${open ? 'htp-collapsible--open' : ''} ${className ?? ''}`}>
            <button
                type="button"
                className="htp-collapsible__summary"
                aria-expanded={open}
                onClick={() => setOpen((current) => !current)}
            >
                <Icon name="chevron-right" size={12} className="htp-collapsible__chevron" />
                {summary}
            </button>
            {open && children && <div className="htp-collapsible__content">{children}</div>}
        </div>
    );
}

function FileLink({
    app,
    path,
    line,
}: {
    readonly app: AppController;
    readonly path: string;
    readonly line?: number;
}): React.ReactNode {
    return (
        <button
            type="button"
            className="htp-link"
            title={`Open ${path}`}
            onClick={() => {
                void app.revealFile(path, line);
            }}
        >
            <Icon name="file-code" size={13} />
            {path.slice(path.lastIndexOf('/') + 1)}
            {line !== undefined && `:${line}`}
        </button>
    );
}

function ToolCard({
    app,
    invocation,
    shellOutput,
    suspended,
    executionFinished,
}: {
    readonly app: AppController;
    readonly invocation: Invocation;
    readonly shellOutput?: string;
    readonly suspended?: boolean;
    readonly executionFinished?: boolean;
}): React.ReactNode {
    const { label: stateLabel, failed, running: pending } = statusLabel(invocation.state, invocation.isError);
    const awaitingBatch = !suspended && pending && executionFinished;
    const running = !suspended && pending && !awaitingBatch;
    const executionLabel = awaitingBatch ? 'Awaiting batch' : stateLabel;
    const label = suspended ? 'Waiting for you' : executionLabel;
    const summary = toolSummary(invocation.toolName, invocation.args);
    const result = useMemo(() => {
        const text = shellOutput ?? textOf(invocation.result);

        return text.length > RESULT_LIMIT
            ? `${text.slice(0, RESULT_LIMIT)}\n… (${text.length - RESULT_LIMIT} more characters)`
            : text;
    }, [invocation.result, shellOutput]);
    const path =
        typeof (invocation.args as { path?: unknown } | undefined)?.path === 'string'
            ? (invocation.args as { path: string }).path
            : undefined;
    const knownPath =
        path && (path.startsWith('/') || app.state.workspaces.some((workspace) => workspace.path)) ? path : undefined;

    function statusIcon(): React.ReactNode {
        if (suspended) {
            return <Icon name="help" size={14} className="cyber-text-yellow" />;
        }

        if (running) {
            return <Spinner size={13} />;
        }

        if (awaitingBatch) {
            return <Icon name="clock" size={14} />;
        }

        return <Icon name={failed ? 'error' : 'check'} size={14} />;
    }

    return (
        <Collapsible
            className={`htp-tool ${failed ? 'htp-tool--failed' : ''}`}
            summary={
                <>
                    {statusIcon()}
                    <Icon name={toolIcon(invocation.toolName)} size={14} />
                    <span className="htp-tool__name htp-truncate" title={invocation.toolName}>
                        {invocation.toolName}
                    </span>
                    {summary && <span className="htp-tool__summary">{summary}</span>}
                    <span
                        className={`htp-tool__status ${!running && failed ? 'cyber-text-magenta' : 'htp-text-muted'}`}
                    >
                        {label}
                    </span>
                </>
            }
        >
            <div className="htp-tool__block">
                <div className="htp-tool__label">Input</div>
                <pre className="htp-pre">{JSON.stringify(invocation.args, null, 2)}</pre>
            </div>
            {knownPath && (
                <div className="htp-tool__block">
                    <FileLink app={app} path={knownPath} />
                </div>
            )}
            {result && (
                <div className="htp-tool__block">
                    <div className="htp-tool__label">{failed ? 'Error' : 'Result'}</div>
                    <pre className="htp-pre htp-pre--scroll">{result}</pre>
                </div>
            )}
            {!result && running && (
                <div className="htp-tool__block htp-text-muted">
                    <Spinner /> Waiting for output…
                </div>
            )}
            {!result && awaitingBatch && (
                <div className="htp-tool__block htp-text-muted">
                    Execution finished. Waiting for the remaining tools.
                </div>
            )}
        </Collapsible>
    );
}

function MessageTimestamp({ createdAt }: { readonly createdAt: Date }): React.ReactNode {
    if (!Number.isFinite(createdAt.getTime())) {
        return null;
    }

    return (
        <time
            className="htp-msg__time"
            dateTime={createdAt.toISOString()}
            title={MESSAGE_TIME_DETAIL.format(createdAt)}
        >
            {MESSAGE_TIME.format(createdAt)}
        </time>
    );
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

function SubagentCard({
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

function CopyMessageButton({
    app,
    markdown,
    kind,
}: {
    readonly app: AppController;
    readonly markdown: string;
    readonly kind: 'question' | 'response';
}): React.ReactNode {
    async function copy(): Promise<void> {
        try {
            await (window.htp ? window.htp.copyText(markdown) : navigator.clipboard.writeText(markdown));
            app.toast('success', kind === 'question' ? 'Question copied as Markdown' : 'Response copied as Markdown');
        } catch (error) {
            app.fail(error, `Copying the ${kind}`);
        }
    }

    return (
        <IconButton
            icon="clipboard"
            label={`Copy ${kind} as Markdown`}
            onClick={() => {
                void copy();
            }}
        />
    );
}

function AssistantMessage({
    app,
    message,
    suspended,
    subagentFor,
    finishedToolCalls,
    streaming,
    routingDecision,
}: {
    readonly app: AppController;
    readonly message: MastraDBMessage;
    readonly suspended: Set<string>;
    readonly subagentFor: (callId: string) => ActiveSubagents[string] | undefined;
    readonly finishedToolCalls?: ReadonlySet<string>;
    readonly streaming: boolean;
    readonly routingDecision?: import('../../shared/model-router').ModelRouterDecision;
}): React.ReactNode {
    const markdown = streaming
        ? ''
        : message.content.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n\n');

    return (
        <div className="htp-msg htp-msg--assistant">
            <div className="htp-msg__avatar" aria-hidden="true">
                <Icon name="zap" size={15} />
            </div>
            <div className="htp-msg__body">
                {message.content.parts.map((part, index) => {
                    if (part.type === 'text') {
                        return part.text.trim() ? <Markdown key={index} text={part.text} /> : null;
                    }

                    if (part.type === 'reasoning') {
                        const reasoning = reasoningText(part);

                        if (!reasoning?.trim()) {
                            return null;
                        }

                        return (
                            <Collapsible
                                key={index}
                                className="htp-reasoning"
                                summary={
                                    <>
                                        <Icon name="circuit" size={13} /> Thinking
                                        <span className="htp-text-muted">{truncate(reasoning, 90)}</span>
                                    </>
                                }
                            >
                                <Markdown text={reasoning} />
                            </Collapsible>
                        );
                    }

                    if (part.type === 'tool-invocation') {
                        const invocation = part.toolInvocation;
                        const callId = toolCallIdOf(invocation);
                        const args = delegationArgs(invocation);

                        if (args && !suspended.has(callId)) {
                            const active = subagentFor(callId);
                            const toolResult = invocation.result as
                                { isError?: boolean; subagentUsage?: SubagentUsage } | undefined;
                            const status = statusLabel(
                                invocation.state,
                                invocation.isError === true || toolResult?.isError === true,
                            );
                            let fallbackStatus = 'completed';

                            if (status.running) {
                                fallbackStatus = 'running';
                            } else if (status.failed) {
                                fallbackStatus = 'error';
                            }

                            // The tool result includes any subagentStop rewrite made after the subagent's last event.
                            const finalized = invocation.state === 'result' || invocation.state === 'output-error';
                            let result = active?.result;

                            if (invocation.state === 'output-error') {
                                const errorText = invocation.errorText?.trim()
                                    ? invocation.errorText
                                    : textOf(invocation.result);

                                result = errorText.length > 0 ? errorText : result;
                            } else if (finalized || !active) {
                                result = textOf(invocation.result);
                            }

                            const state = {
                                ...args,
                                ...active,
                                status: finalized ? fallbackStatus : (active?.status ?? fallbackStatus),
                                result,
                            };

                            return (
                                <SubagentCard
                                    key={invocation.toolCallId || index}
                                    state={state}
                                    label={active ? undefined : status.label}
                                    stats={toolResult?.subagentUsage}
                                />
                            );
                        }

                        return (
                            <ToolCard
                                key={part.toolInvocation.toolCallId || index}
                                app={app}
                                invocation={part.toolInvocation}
                                suspended={suspended.has(callId)}
                                executionFinished={finishedToolCalls?.has(callId)}
                            />
                        );
                    }

                    return null;
                })}
                <div className="htp-msg__actions">
                    {markdown.trim() && <CopyMessageButton app={app} markdown={markdown} kind="response" />}
                    <MessageTimestamp createdAt={message.createdAt} />
                </div>
                {routingDecision && (
                    <div
                        className="htp-msg__meta htp-msg__meta--routed"
                        title={routingDecision.fallbackReason ?? routingDecision.modelId}
                    >
                        {routingDecision.routerName} · {routingDecision.routeName} · {routingDecision.modelId} ·
                        Reasoning: {routingDecision.effort ?? 'Default'}
                        {routingDecision.fallbackReason && (
                            <span className="cyber-text-yellow"> · Fallback: {routingDecision.fallbackReason}</span>
                        )}
                    </div>
                )}
            </div>
            {!routingDecision && typeof message.content.metadata?.modelId === 'string' && (
                <div className="htp-msg__meta" title={message.content.metadata.modelId}>
                    {message.content.metadata.modelId}
                </div>
            )}
        </div>
    );
}

interface Approval {
    toolCallId: string;
    toolName: string;
    args: unknown;
}

interface Suspension extends Approval {
    suspendPayload: unknown;
}

function ApprovalCard({
    invocation,
    onApprove,
    onReject,
    sessionAction,
    policy,
}: {
    readonly invocation: Approval;
    readonly onApprove: (always: boolean) => void;
    readonly onReject: () => void;
    readonly sessionAction: SessionActionGuard;
    readonly policy?: PermissionPolicyView;
}): React.ReactNode {
    const args = (invocation.args ?? {}) as Record<string, unknown>;
    const [busy, setBusy] = useState(false);
    const act = (always: boolean, reject = false): void => {
        if (busy || sessionAction.isPending()) {
            return;
        }

        setBusy(true);

        if (reject) {
            onReject();
        } else {
            onApprove(always);
        }
    };

    return (
        <div className="cyber-card htp-interaction" role="region" aria-label="Approval required">
            <div className="cyber-card__header">
                <span className="cyber-card__title">
                    <Icon name="shield" size={16} /> {policy === 'ask' ? 'Review' : 'Allow'} {invocation.toolName}?
                </span>
                {busy && <Spinner />}
            </div>
            <div className="cyber-card__body">
                {typeof args.command === 'string' ? (
                    <pre className="htp-pre htp-pre--scroll">{args.command}</pre>
                ) : (
                    <pre className="htp-pre htp-pre--scroll">{JSON.stringify(args, null, 2)}</pre>
                )}
                <p className="htp-text-muted">
                    Review the {typeof args.command === 'string' ? 'command' : 'input'} before it runs.
                </p>
            </div>
            <div className="cyber-card__footer htp-row">
                <button
                    type="button"
                    className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                    disabled={busy || sessionAction.pending}
                    onClick={() => act(false, true)}
                >
                    Skip
                </button>
                {!EXTERNAL_FILE_TOOLS.includes(invocation.toolName) && (
                    <button
                        type="button"
                        className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                        disabled={busy || sessionAction.pending}
                        onClick={() => act(true)}
                    >
                        Allow for this session
                    </button>
                )}
                <button
                    type="button"
                    className="cyber-btn cyber-btn--sm cyber-btn--filled"
                    disabled={busy || sessionAction.pending}
                    onClick={() => act(false)}
                >
                    <Icon name="check" size={14} /> Allow once
                </button>
            </div>
        </div>
    );
}

interface QuestionOption {
    label: string;
    description?: string;
    recommended?: boolean;
}

/** Payload of a suspended `ask_user` call. */
interface QuestionPayload {
    question: string;
    options?: QuestionOption[];
    selectionMode?: string;
}

function HandoffCard({
    offer,
    disabled,
    onDecision,
}: {
    readonly offer: HandoffOffer;
    readonly disabled: boolean;
    readonly onDecision: (choice: number | null) => Promise<void>;
}): ReactNode {
    const submitting = useRef(false);
    const [pending, setPending] = useState(false);
    const [failure, setFailure] = useState<string>();
    const decide = async (choice: number | null): Promise<void> => {
        if (disabled || submitting.current) {
            return;
        }

        submitting.current = true;
        setPending(true);
        setFailure(undefined);

        try {
            await onDecision(choice);
        } catch (error) {
            setFailure(errorMessage(error));
        } finally {
            // The ref excludes any other decision while this request is pending.
            // eslint-disable-next-line require-atomic-updates
            submitting.current = false;
            setPending(false);
        }
    };

    return (
        <section className="cyber-card htp-interaction" aria-label="Agent handoff">
            <div className="cyber-card__header">
                <span className="cyber-card__title">Hand off conversation</span>
                {pending && (
                    <span role="status">
                        <Spinner /> Applying choice…
                    </span>
                )}
            </div>
            <div className="cyber-card__body">
                {offer.message && <p>{offer.message}</p>}
                <div className="htp-options">
                    {offer.choices.map((choice, index) => (
                        <button
                            key={`${choice.label}:${index}`}
                            type="button"
                            disabled={disabled || pending}
                            className="htp-option"
                            onClick={() => {
                                void decide(index);
                            }}
                        >
                            <strong>{choice.label}</strong>
                            <span className="htp-text-muted">
                                {choice.agentName}
                                {choice.modelId && ` · ${choice.modelId}`}
                            </span>
                            <span style={{ whiteSpace: 'pre-wrap' }}>{choice.prompt}</span>
                        </button>
                    ))}
                </div>
                {failure && (
                    <Alert tone="error" title="Could not apply handoff">
                        {failure}
                    </Alert>
                )}
            </div>
            <div className="cyber-card__footer">
                <button
                    type="button"
                    className="cyber-btn cyber-btn--sm"
                    disabled={disabled || pending}
                    onClick={() => {
                        void decide(null);
                    }}
                >
                    Keep current agent
                </button>
            </div>
        </section>
    );
}

function QuestionCard({
    payload,
    onSubmit,
    sessionAction,
}: {
    readonly payload: QuestionPayload;
    readonly onSubmit: (answer: string | string[]) => Promise<'sent' | 'unavailable'>;
    readonly sessionAction: SessionActionGuard;
}): React.ReactNode {
    const [text, setText] = useState('');
    const [selected, setSelected] = useState<string[]>([]);
    const [submission, setSubmission] = useState<'sending' | 'sent' | 'unavailable'>();
    const [submissionError, setSubmissionError] = useState<string>();
    const locked = submission !== undefined || sessionAction.pending;
    const multiple = payload.selectionMode === 'multi_select';
    const submit = async (answer: string | string[]): Promise<void> => {
        if (locked || sessionAction.isPending() || answer.length === 0) {
            return;
        }

        setSubmissionError(undefined);
        setSubmission('sending');

        try {
            setSubmission(await onSubmit(answer));
        } catch (error) {
            setSubmissionError(errorMessage(error));
            setSubmission(undefined);
        }
    };

    return (
        <div className="cyber-card htp-interaction" role="form" aria-label="Question from the agent">
            <div className="cyber-card__header">
                <span className="cyber-card__title">
                    <Icon name="help" size={16} /> The agent needs your input
                </span>
                <span className="htp-row" role="status">
                    {submission === 'sending' && (
                        <>
                            <Spinner /> Sending answer…
                        </>
                    )}
                    {submission === 'sent' && 'Answer sent'}
                </span>
            </div>
            <div className="cyber-card__body">
                <Markdown text={payload.question} />
                {payload.options && (
                    <div className="htp-options">
                        {payload.options.map((option) => (
                            <button
                                key={option.label}
                                type="button"
                                disabled={locked}
                                className={`htp-option ${selected.includes(option.label) ? 'htp-option--selected' : ''}`}
                                onClick={() => {
                                    if (locked || sessionAction.isPending()) {
                                        return;
                                    }

                                    let next;

                                    if (multiple) {
                                        if (selected.includes(option.label)) {
                                            next = selected.filter((label) => label !== option.label);
                                        } else {
                                            next = [...selected, option.label];
                                        }
                                    } else {
                                        next = [option.label];
                                    }

                                    setSelected(next);

                                    if (!multiple) {
                                        void submit(option.label);
                                    }
                                }}
                            >
                                <span>{option.label}</span>
                                {option.recommended && <Badge tone="green">Recommended</Badge>}
                                {option.description && <span className="htp-text-muted">{option.description}</span>}
                            </button>
                        ))}
                    </div>
                )}
                {submissionError !== undefined && (
                    <Alert tone="error" title="Could not submit your answer">
                        {submissionError}
                    </Alert>
                )}
                {submission === 'unavailable' && (
                    <Alert tone="warning" title="This question is no longer waiting for an answer" />
                )}
            </div>
            <form
                className="cyber-card__footer htp-row"
                onSubmit={(event) => {
                    event.preventDefault();
                    void submit(multiple && text.trim() === '' ? selected : text.trim());
                }}
            >
                <input
                    className="cyber-input cyber-input--sm htp-grow"
                    value={text}
                    disabled={locked}
                    placeholder={multiple ? 'Or type another answer…' : 'Type an answer…'}
                    onChange={(event) => setText(event.target.value)}
                />
                <button
                    type="submit"
                    className="cyber-btn cyber-btn--sm cyber-btn--filled"
                    disabled={locked || (multiple && text.trim() === '' && selected.length === 0)}
                >
                    Answer
                </button>
            </form>
        </div>
    );
}

function useSuspensionDecision(app: AppController, sessionAction: SessionActionGuard) {
    const submissionLocked = useRef(false);
    const [locked, setLocked] = useState(false);
    const unlock = (): void => {
        submissionLocked.current = false;
        setLocked(false);
    };
    const submit = async (respond: () => ReturnType<SessionConnection['respond']>): Promise<void> => {
        if (submissionLocked.current || sessionAction.isPending()) {
            return;
        }

        submissionLocked.current = true;
        setLocked(true);

        try {
            if ((await respond()) === 'unavailable') {
                app.toast('warning', 'This request is no longer waiting for a response');
            }
        } catch (error) {
            unlock();
            app.toast('error', 'Could not submit your response', errorMessage(error));
        }
    };

    return { locked: locked || sessionAction.pending, submit };
}

function SuspensionDecisionCard({
    app,
    suspension,
    onDecide,
    sessionAction,
}: {
    readonly app: AppController;
    readonly suspension: Suspension;
    readonly sessionAction: SessionActionGuard;
    readonly onDecide: (answer: 'Yes' | 'No') => ReturnType<SessionConnection['respond']>;
}): React.ReactNode {
    const { locked, submit } = useSuspensionDecision(app, sessionAction);
    const mcpSkill = suspension.toolName === MCP_SKILL_TOOL.read;
    const payload = suspension.suspendPayload as { question?: string } | undefined;

    return (
        <Alert tone="warning" title={mcpSkill ? 'Use MCP skill?' : `${suspension.toolName} is waiting for you`}>
            <pre className="htp-pre">
                {mcpSkill ? payload?.question : JSON.stringify(suspension.suspendPayload, null, 2)}
            </pre>
            <div className="htp-row">
                <button
                    type="button"
                    className="cyber-btn cyber-btn--sm cyber-btn--filled"
                    disabled={locked}
                    onClick={() => {
                        void submit(() => onDecide('Yes'));
                    }}
                >
                    {mcpSkill ? 'Allow once' : 'Continue'}
                </button>
                <button
                    type="button"
                    className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                    disabled={locked}
                    onClick={() => {
                        void submit(() => onDecide('No'));
                    }}
                >
                    Decline
                </button>
            </div>
        </Alert>
    );
}

function PlanCard({
    app,
    threadId,
    workspacePath,
    path,
    onDecide,
    sessionAction,
}: {
    readonly app: AppController;
    readonly threadId: string;
    readonly workspacePath: string | undefined;
    readonly path: string;
    readonly sessionAction: SessionActionGuard;
    readonly onDecide: (action: 'approved' | 'rejected', feedback: string) => ReturnType<SessionConnection['respond']>;
}): React.ReactNode {
    const { locked, submit } = useSuspensionDecision(app, sessionAction);
    const [plan, setPlan] = useState<string>();
    const [feedback, setFeedback] = useState('');
    useEffect(() => {
        void app.api.plan(threadId, workspacePath, path).then(
            (result) => setPlan(result.plan),
            (error: unknown) => setPlan(`Could not read the plan file: ${String(error)}`),
        );
    }, [app, threadId, workspacePath, path]);

    return (
        <div className="cyber-card htp-interaction htp-plan" role="region" aria-label="Plan review">
            <div className="cyber-card__header">
                <span className="cyber-card__title">
                    <Icon name="file-text" size={16} /> Review the plan
                </span>
                <button
                    type="button"
                    className="cyber-btn cyber-btn--ghost cyber-btn--sm"
                    onClick={() => {
                        void app.openPlan(threadId, workspacePath, path);
                    }}
                >
                    Open file
                </button>
            </div>
            <div className="cyber-card__body htp-plan__body">
                {plan === undefined ? <Spinner /> : <Markdown text={plan} />}
            </div>
            <form
                className="cyber-card__footer htp-row"
                onSubmit={(event) => {
                    event.preventDefault();
                    const revision = feedback.trim();
                    void submit(() => onDecide(revision ? 'rejected' : 'approved', revision));
                }}
            >
                <input
                    className="cyber-input cyber-input--sm htp-grow"
                    value={feedback}
                    disabled={locked}
                    placeholder="Feedback for a revision (optional)"
                    onChange={(event) => setFeedback(event.target.value)}
                />
                <button
                    type="submit"
                    className="cyber-btn cyber-btn--sm cyber-btn--filled"
                    disabled={locked || plan === undefined}
                >
                    <Icon name="check" size={14} /> Approve and build
                </button>
            </form>
        </div>
    );
}

function TaskList({ tasks }: { readonly tasks: DisplayState['tasks'] }): React.ReactNode {
    if (tasks.length === 0) {
        return null;
    }

    return (
        <Collapsible
            className="htp-tasks"
            defaultOpen
            summary={
                <>
                    <Icon name="check" size={13} /> Tasks{' '}
                    <span className="htp-text-muted">
                        {tasks.filter((task) => task.status === 'completed').length}/{tasks.length}
                    </span>
                </>
            }
        >
            <ul className="htp-tasks__list">
                {tasks.map((task) => (
                    <li key={task.id} className={task.status === 'completed' ? 'htp-text-muted htp-strike' : undefined}>
                        <Icon name={task.status === 'completed' ? 'check' : 'clock'} size={13} />
                        {task.content}
                    </li>
                ))}
            </ul>
        </Collapsible>
    );
}

function FollowUps({
    items,
    onAction,
    disabled,
}: {
    readonly items: SessionViewState['queuedMessages'];
    readonly onAction: (id: string, action: 'cancel' | 'steer') => void;
    readonly disabled: boolean;
}): React.ReactNode {
    if (items.length === 0) {
        return null;
    }

    return (
        <div className="htp-queued">
            <Icon name="clock" size={14} />
            {items.some(({ retry }) => retry) ? 'Follow-up messages' : 'Queued for after this turn:'}
            {items.map(({ id, text, pending, retry }) => (
                <span key={id} className="htp-queued__item">
                    <span title={text}>{truncate(text, 80)}</span>
                    {retry && (
                        <span className="htp-text-muted">
                            Steering failed. This message will not send automatically. Choose Steer to retry or Cancel
                            to remove it.
                        </span>
                    )}
                    <button
                        type="button"
                        className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                        aria-label={`Steer with queued message: ${truncate(text, 80)}`}
                        disabled={disabled || pending}
                        onClick={() => onAction(id, 'steer')}
                    >
                        Steer
                    </button>
                    <button
                        type="button"
                        className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                        aria-label={`Cancel queued message: ${truncate(text, 80)}`}
                        disabled={disabled || pending}
                        onClick={() => onAction(id, 'cancel')}
                    >
                        Cancel
                    </button>
                </span>
            ))}
        </div>
    );
}

interface TranscriptProps {
    readonly app: AppController;
    readonly connection: SessionConnection;
    readonly view: SessionViewState;
}

/** The conversation: stored messages, the run in flight, and the cards that need the user's decision. */
export function Transcript({ app, connection, view }: TranscriptProps): React.ReactNode {
    const transcript = useRef<HTMLDivElement>(null);
    const content = useRef<HTMLDivElement>(null);
    const lastScrollEnd = useRef(0);
    const isSessionActionPending = (): boolean => app.state.sessionActions.has(connection.threadId);
    const sessionAction: SessionActionGuard = {
        pending: useSyncExternalStore(app.store.subscribe, isSessionActionPending, isSessionActionPending),
        isPending: isSessionActionPending,
    };
    const display: DisplayState | null = view.display;
    const liveIds = useMemo(() => new Set(view.liveMessages.map((message) => message.id)), [view.liveMessages]);
    const routedMessages = useMemo(
        () => new Map(view.routing.turns.map(({ messageId, decision }) => [messageId, decision])),
        [view.routing.turns],
    );
    const messages = useMemo(() => {
        // A message being streamed is not stored yet; once the run ends the reloaded history replaces it.
        return [...view.messages.filter((message) => !liveIds.has(message.id)), ...view.liveMessages];
    }, [view.messages, view.liveMessages, liveIds]);
    const delegationOwners = useMemo(() => {
        const owners = new Map<string, string>();

        for (const message of messages) {
            if (message.role !== 'assistant') {
                continue;
            }

            for (const part of message.content.parts) {
                if (
                    part.type === 'tool-invocation' &&
                    part.toolInvocation.toolCallId &&
                    delegationArgs(part.toolInvocation)
                ) {
                    owners.set(part.toolInvocation.toolCallId, message.id);
                }
            }
        }

        return owners;
    }, [messages]);
    const activeSubagents = display?.activeSubagents;
    const timeline = useMemo(() => {
        // Nested calls and calls whose tool message has not arrived yet have no inline card.
        const standalone = Object.entries(activeSubagents ?? {})
            .filter(([id]) => !delegationOwners.has(id))
            .map(([id, state]) => ({ kind: 'subagent' as const, at: state.startedAt ?? Infinity, id, state }));

        return orderRunTimeline(messages, view.runStatus?.stops ?? [], standalone);
    }, [messages, view.runStatus?.stops, activeSubagents, delegationOwners]);
    const approvals = Object.values(display?.pendingApprovals ?? {}) as Approval[];
    const suspensions = Object.values(display?.pendingSuspensions ?? {}) as Suspension[];
    const latestRun = view.runStatus?.current;
    const handoff = latestRun?.state === 'complete' && latestRun.modeId === view.modeId ? latestRun.handoff : undefined;
    const suspendedIds = new Set(suspensions.map((suspension) => suspension.toolCallId));
    const toolsRunning = Object.values(display?.activeTools ?? {}).some((tool) => tool.status === 'running');
    const usage = display?.tokenUsage;
    const tokens = usage?.totalTokens ? tokenSummary(usage) : '';
    const workspaceName = connection.workspacePath?.slice(connection.workspacePath.lastIndexOf('/') + 1) ?? 'this chat';

    const syncScroll = useCallback((): void => {
        const viewport = transcript.current;

        if (!viewport || viewport.clientHeight === 0) {
            return;
        }

        const end = viewport.scrollHeight - viewport.clientHeight;
        // A scroll can reach the previous end before growth is observed or the scroll event is delivered.
        // When content shrinks, the browser can clamp that position to the new end.
        const reachableEnd = Math.min(lastScrollEnd.current, end);
        const scrollTop = viewport.scrollTop;
        const following = scrollTop >= reachableEnd - 2;
        lastScrollEnd.current = end;
        viewport.dataset.followingLatest = String(following);

        if (following && scrollTop !== end) {
            viewport.scrollTop = end;
        }
    }, []);

    // Apply after React commits, including when the opening indicator gives way to loaded history.
    useLayoutEffect(syncScroll, [syncScroll, timeline, view.status]);

    useEffect(() => {
        const inner = content.current;

        return inner ? installChatCopy(inner) : undefined;
    }, []);

    useLayoutEffect(() => {
        const viewport = transcript.current;
        const inner = content.current;

        if (!viewport || !inner) {
            return undefined;
        }

        // Catch layout changes that occur without a transcript update, such as font loading or resizing the pane.
        const observer = new ResizeObserver(syncScroll);
        observer.observe(viewport);
        observer.observe(inner);

        return () => observer.disconnect();
    }, [syncScroll]);

    return (
        <div
            ref={transcript}
            className="htp-transcript"
            data-following-latest="true"
            role="log"
            aria-live="polite"
            onScroll={syncScroll}
            onClick={(event) => {
                const anchor = event.target instanceof Element ? event.target.closest('.htp-md a[href]') : null;
                const location = fileLinkLocation(anchor?.getAttribute('href') ?? '');

                if (location === undefined) {
                    return;
                }

                event.preventDefault();
                const file = parseFileLink(location);
                const path = file && resolveFileLinkPath(file.path, connection.workspacePath);

                if (path) {
                    void app.revealFile(path, file.position?.line, file.position?.column);
                } else {
                    app.toast('warning', 'Could not open the file link', location);
                }
            }}
        >
            <div ref={content} className="htp-transcript__inner">
                {view.status === 'connecting' && !view.snapshotLoaded && (
                    <div className="htp-transcript__state">
                        <Spinner /> Opening the session…
                    </div>
                )}
                {view.status === 'error' && (
                    <Alert tone="error" title="Connection problem">
                        {view.error}
                    </Alert>
                )}
                {(view.status === 'live' || (view.status === 'connecting' && view.snapshotLoaded)) &&
                    messages.length === 0 &&
                    !view.running && (
                        <div className="htp-transcript__empty">
                            <Icon name="zap" size={28} />
                            <p>Describe a task. The agent reads, edits and runs commands in {workspaceName}.</p>
                        </div>
                    )}
                {timeline.map((item) => {
                    if (item.kind === 'subagent') {
                        return <SubagentCard key={`subagent:${item.id}`} state={item.state} />;
                    }

                    if (item.kind === 'stop') {
                        return (
                            <RunStopNotice
                                key={`stop:${item.stop.id}`}
                                stop={item.stop}
                                current={currentRunStop(view.runStatus)?.id === item.stop.id}
                                connection={connection}
                                view={view}
                                blocked={approvals.length > 0 || suspensions.length > 0}
                                sessionAction={sessionAction}
                            />
                        );
                    }

                    const { message } = item;

                    if (isUserMessage(message)) {
                        const parts = userMessageTextParts(message);
                        const markdown = parts.join('\n\n');

                        return (
                            <div key={message.id} className="htp-msg htp-msg--user">
                                <div className="htp-msg__bubble">
                                    {parts.map((text, index) => (
                                        <Markdown key={index} text={text} />
                                    ))}
                                    {userMessageImages(message).map((image, index) => (
                                        <img
                                            key={index}
                                            className="htp-chat-image"
                                            src={image.url}
                                            alt={image.filename}
                                            loading="lazy"
                                        />
                                    ))}
                                </div>
                                <div className="htp-msg__actions">
                                    {markdown.trim() && (
                                        <CopyMessageButton app={app} markdown={markdown} kind="question" />
                                    )}
                                    <MessageTimestamp createdAt={message.createdAt} />
                                </div>
                            </div>
                        );
                    }

                    if (message.role === 'assistant') {
                        return (
                            <AssistantMessage
                                key={message.id}
                                app={app}
                                message={message}
                                suspended={suspendedIds}
                                finishedToolCalls={view.finishedToolCalls}
                                subagentFor={(callId) =>
                                    delegationOwners.get(callId) === message.id ? activeSubagents?.[callId] : undefined
                                }
                                streaming={view.running && liveIds.has(message.id)}
                                routingDecision={routedMessages.get(message.id)}
                            />
                        );
                    }

                    if (message.role === 'signal') {
                        return (
                            <div key={message.id} className="htp-msg htp-msg--signal">
                                <Icon name="pin" size={12} /> Additional context was added to this turn
                                <MessageTimestamp createdAt={message.createdAt} />
                            </div>
                        );
                    }

                    return null;
                })}
                <RunStops
                    connection={connection}
                    view={view}
                    blocked={approvals.length > 0 || suspensions.length > 0}
                    sessionAction={sessionAction}
                    showStops={false}
                />
                {handoff && latestRun && (
                    <HandoffCard
                        key={latestRun.id}
                        offer={handoff}
                        disabled={
                            view.status !== 'live' ||
                            view.running ||
                            view.submitting ||
                            sessionAction.pending ||
                            approvals.length > 0 ||
                            suspensions.length > 0
                        }
                        onDecision={async (choice) => {
                            if (!sessionAction.isPending()) {
                                await connection.decideHandoff(latestRun.id, choice);
                            }
                        }}
                    />
                )}
                {approvals.map((approval) => (
                    <ApprovalCard
                        key={approval.toolCallId}
                        invocation={approval}
                        sessionAction={sessionAction}
                        policy={view.permissions.categories?.mcp}
                        onReject={() => {
                            void connection.reject(approval.toolCallId);
                        }}
                        onApprove={(always) => {
                            void connection.approve(approval.toolCallId, { alwaysAllowCategory: always });
                        }}
                    />
                ))}
                {suspensions.map((suspension) => {
                    if (suspension.toolName === 'ask_user') {
                        return (
                            <QuestionCard
                                key={suspension.toolCallId}
                                payload={suspension.suspendPayload as QuestionPayload}
                                sessionAction={sessionAction}
                                onSubmit={(answer) => connection.respond(suspension.toolCallId, answer)}
                            />
                        );
                    }

                    if (suspension.toolName === 'submit_plan') {
                        return (
                            <PlanCard
                                key={suspension.toolCallId}
                                app={app}
                                threadId={connection.threadId}
                                workspacePath={connection.workspacePath}
                                path={(suspension.suspendPayload as { path: string }).path}
                                sessionAction={sessionAction}
                                onDecide={(action, feedback) =>
                                    connection.respond(suspension.toolCallId, { action, feedback })
                                }
                            />
                        );
                    }

                    return (
                        <SuspensionDecisionCard
                            key={suspension.toolCallId}
                            app={app}
                            suspension={suspension}
                            sessionAction={sessionAction}
                            onDecide={(answer) => connection.respond(suspension.toolCallId, answer)}
                        />
                    );
                })}
                <TaskList tasks={view.tasks} />
                <FollowUps
                    items={view.queuedMessages}
                    disabled={view.status !== 'live' || view.submitting || sessionAction.pending}
                    onAction={(id, action) => {
                        if (sessionAction.isPending()) {
                            return;
                        }

                        void connection.actOnQueuedMessage(id, action).catch((error: unknown) => {
                            app.fail(
                                error,
                                action === 'steer'
                                    ? 'Steering with the queued message'
                                    : 'Cancelling the queued message',
                            );
                        });
                    }}
                />
                {(view.running || tokens) && (
                    <div className="htp-working">
                        {view.running && (
                            <>
                                <Spinner />
                                {toolsRunning ? 'Running tools…' : 'Thinking…'}
                            </>
                        )}
                        {tokens && (
                            <span
                                className="htp-text-muted"
                                title="Cumulative usage for the main agent in this session. Input includes cached input."
                            >
                                Main agent tokens · {tokens}
                            </span>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
}
