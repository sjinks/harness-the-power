import { type ReactNode, useEffect, useMemo, useState } from 'react';
import type { MastraDBMessage, MastraMessagePart } from '@mastra/client-js';
import type { PermissionPolicyView } from '../../shared/protocol';
import type { DisplayState, SessionConnection, SessionViewState } from '../hooks/useSession';
import { truncate } from '../lib/format';
import type { AppController } from '../state/controller';
import { Markdown } from './Markdown';
import { Alert, Badge, Icon, Spinner } from './ui';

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
};

const RESULT_LIMIT = 4000;

type Invocation = Extract<MastraMessagePart, { type: 'tool-invocation' }>['toolInvocation'];

function isUserMessage(message: MastraDBMessage): boolean {
    return (
        message.role === 'user' ||
        (message.role === 'signal' &&
            (message.content as { metadata?: { signal?: { type?: string } } }).metadata?.signal?.type === 'user')
    );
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
        return files.map((line) => line.replace(/^\*\*\* (Add|Update|Delete) File: /, '$1 ')).join(', ');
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
            onClick={() => void app.revealFile(path, line)}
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
}: {
    readonly app: AppController;
    readonly invocation: Invocation;
    readonly shellOutput?: string;
    readonly suspended?: boolean;
}): React.ReactNode {
    const { label: stateLabel, failed } = statusLabel(invocation.state, invocation.isError);
    const running = !suspended && statusLabel(invocation.state, invocation.isError).running;
    const label = suspended ? 'Waiting for you' : stateLabel;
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
    return (
        <Collapsible
            className={`htp-tool ${failed ? 'htp-tool--failed' : ''}`}
            summary={
                <>
                    {suspended ? (
                        <Icon name="help" size={14} className="cyber-text-yellow" />
                    ) : running ? (
                        <Spinner size={13} />
                    ) : (
                        <Icon name={failed ? 'error' : 'check'} size={14} />
                    )}
                    <Icon name={toolIcon(invocation.toolName)} size={14} />
                    <span className="htp-tool__name">{invocation.toolName}</span>
                    {summary && <span className="htp-tool__summary">{summary}</span>}
                    <span
                        className={`htp-tool__status ${running ? 'htp-text-muted' : failed ? 'cyber-text-magenta' : 'htp-text-muted'}`}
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
        </Collapsible>
    );
}

function AssistantMessage({
    app,
    message,
    suspended,
}: {
    readonly app: AppController;
    readonly message: MastraDBMessage;
    readonly suspended: Set<string>;
}): React.ReactNode {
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
                        return (
                            <Collapsible
                                key={index}
                                className="htp-reasoning"
                                summary={
                                    <>
                                        <Icon name="circuit" size={13} /> Thinking
                                        <span className="htp-text-muted">{truncate(part.reasoning, 90)}</span>
                                    </>
                                }
                            >
                                <Markdown text={part.reasoning} />
                            </Collapsible>
                        );
                    }
                    if (part.type === 'tool-invocation') {
                        return (
                            <ToolCard
                                key={part.toolInvocation.toolCallId || index}
                                app={app}
                                invocation={part.toolInvocation}
                                suspended={suspended.has(part.toolInvocation.toolCallId ?? '')}
                            />
                        );
                    }
                    return null;
                })}
            </div>
            {typeof message.content.metadata?.modelId === 'string' && (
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
    policy,
}: {
    readonly invocation: Approval;
    readonly onApprove: (always: boolean) => void;
    readonly onReject: () => void;
    readonly policy?: PermissionPolicyView;
}): React.ReactNode {
    const args = (invocation.args ?? {}) as Record<string, unknown>;
    const [busy, setBusy] = useState(false);
    const act = (always: boolean, reject = false): void => {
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
                    disabled={busy}
                    onClick={() => act(false, true)}
                >
                    Skip
                </button>
                <button
                    type="button"
                    className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                    disabled={busy}
                    onClick={() => act(true)}
                >
                    Allow for this session
                </button>
                <button
                    type="button"
                    className="cyber-btn cyber-btn--sm cyber-btn--filled"
                    disabled={busy}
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

function QuestionCard({
    payload,
    onSubmit,
}: {
    readonly payload: QuestionPayload;
    readonly onSubmit: (answer: string | string[]) => void;
}): React.ReactNode {
    const [text, setText] = useState('');
    const [selected, setSelected] = useState<string[]>([]);
    const multiple = payload.selectionMode === 'multi_select';
    const submit = (answer: string | string[]): void => {
        if (answer.length > 0) {
            onSubmit(answer);
        }
    };
    return (
        <div className="cyber-card htp-interaction" role="form" aria-label="Question from the agent">
            <div className="cyber-card__header">
                <span className="cyber-card__title">
                    <Icon name="help" size={16} /> The agent needs your input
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
                                className={`htp-option ${selected.includes(option.label) ? 'htp-option--selected' : ''}`}
                                onClick={() => {
                                    const next = multiple
                                        ? selected.includes(option.label)
                                            ? selected.filter((label) => label !== option.label)
                                            : [...selected, option.label]
                                        : [option.label];
                                    setSelected(next);
                                    if (!multiple) {
                                        submit(option.label);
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
            </div>
            <form
                className="cyber-card__footer htp-row"
                onSubmit={(event) => {
                    event.preventDefault();
                    submit(multiple && text.trim() === '' ? selected : text.trim());
                }}
            >
                <input
                    className="cyber-input cyber-input--sm htp-grow"
                    value={text}
                    placeholder={multiple ? 'Or type another answer…' : 'Type an answer…'}
                    onChange={(event) => setText(event.target.value)}
                />
                <button
                    type="submit"
                    className="cyber-btn cyber-btn--sm cyber-btn--filled"
                    disabled={multiple && text.trim() === '' && selected.length === 0}
                >
                    Answer
                </button>
            </form>
        </div>
    );
}

function PlanCard({
    app,
    threadId,
    workspacePath,
    path,
    onDecide,
}: {
    readonly app: AppController;
    readonly threadId: string;
    readonly workspacePath: string | undefined;
    readonly path: string;
    readonly onDecide: (action: 'approved' | 'rejected', feedback: string) => void;
}): React.ReactNode {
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
                    onClick={() => void app.openPlan(threadId, workspacePath, path)}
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
                    onDecide(feedback.trim() ? 'rejected' : 'approved', feedback.trim());
                }}
            >
                <input
                    className="cyber-input cyber-input--sm htp-grow"
                    value={feedback}
                    placeholder="Feedback for a revision (optional)"
                    onChange={(event) => setFeedback(event.target.value)}
                />
                <button
                    type="submit"
                    className="cyber-btn cyber-btn--sm cyber-btn--filled"
                    disabled={plan === undefined}
                >
                    <Icon name="check" size={14} /> Approve and build
                </button>
            </form>
        </div>
    );
}

function TaskList({
    tasks,
}: {
    readonly tasks: { id?: string; subject?: string; description?: string; status?: string }[];
}): React.ReactNode {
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
                {tasks.map((task, index) => (
                    <li
                        key={task.id ?? index}
                        className={task.status === 'completed' ? 'htp-text-muted htp-strike' : undefined}
                    >
                        <Icon name={task.status === 'completed' ? 'check' : 'clock'} size={13} />
                        {task.description ?? task.subject}
                    </li>
                ))}
            </ul>
        </Collapsible>
    );
}

function SubagentCard({
    state,
}: {
    readonly state: {
        agentType?: string;
        displayName?: string;
        task: string;
        status: string;
        toolCalls?: { name: string; isError?: boolean }[];
        textDelta?: string;
    };
}): React.ReactNode {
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
                    <span className="htp-tool__name">{state.displayName ?? state.agentType}</span>
                    <span className="htp-tool__summary">{truncate(state.task, 120)}</span>
                    {state.toolCalls && state.toolCalls.length > 0 && (
                        <span className="htp-text-muted">{state.toolCalls.length} tool calls</span>
                    )}
                </>
            }
        >
            {state.toolCalls && state.toolCalls.length > 0 && (
                <ul className="htp-pre htp-pre--scroll">
                    {state.toolCalls.map((call, index) => (
                        <li key={index}>
                            {call.isError ? '✗' : '✓'} {call.name}
                        </li>
                    ))}
                </ul>
            )}
            {state.textDelta && <Markdown text={state.textDelta} />}
        </Collapsible>
    );
}

function FollowUps({ items }: { readonly items: string[] }): React.ReactNode {
    if (items.length === 0) {
        return null;
    }
    return (
        <div className="htp-queued">
            <Icon name="clock" size={14} />
            Queued for after this turn:
            {items.map((item, index) => (
                <span key={index} className="htp-queued__item">
                    {truncate(item, 80)}
                </span>
            ))}
        </div>
    );
}

interface TranscriptProps {
    readonly app: AppController;
    readonly connection: SessionConnection;
    readonly view: SessionViewState;
    readonly queued: string[];
}

/** The conversation: stored messages, the run in flight, and the cards that need the user's decision. */
export function Transcript({ app, connection, view, queued }: TranscriptProps): React.ReactNode {
    const display: DisplayState | null = view.display;
    const messages = useMemo(() => {
        // A message being streamed is not stored yet; once the run ends the reloaded history replaces it.
        const liveIds = new Set(view.liveMessages.map((message) => message.id));
        return [...view.messages.filter((message) => !liveIds.has(message.id)), ...view.liveMessages];
    }, [view.messages, view.liveMessages]);
    const approvals = Object.values(display?.pendingApprovals ?? {}) as Approval[];
    const suspensions = Object.values(display?.pendingSuspensions ?? {}) as Suspension[];
    const suspendedIds = new Set(suspensions.map((suspension) => suspension.toolCallId));
    const subagents = Object.values(display?.activeSubagents ?? {});
    const toolsRunning = Object.values(display?.activeTools ?? {}).some((tool) => tool.status === 'running');
    const totalTokens = display?.tokenUsage?.totalTokens;
    const workspaceName = connection.workspacePath?.slice(connection.workspacePath.lastIndexOf('/') + 1) ?? 'this chat';

    useEffect(() => {
        // Keep the newest turn in view while the agent works, without yanking the view back when the user scrolls up.
        if (view.running || view.liveMessages.length > 0) {
            const element = document.querySelector('.htp-transcript');
            if (element) {
                element.scrollTop = element.scrollHeight;
            }
        }
    }, [messages, view.running, view.liveMessages.length, approvals, suspensions, subagents, queued]);

    return (
        <div className="htp-transcript" role="log" aria-live="polite">
            <div className="htp-transcript__inner">
                {view.status === 'connecting' && (
                    <div className="htp-transcript__state">
                        <Spinner /> Opening the session…
                    </div>
                )}
                {view.status === 'error' && (
                    <Alert tone="error" title="Connection problem">
                        {view.error}
                    </Alert>
                )}
                {view.status === 'live' && messages.length === 0 && !view.running && (
                    <div className="htp-transcript__empty">
                        <Icon name="zap" size={28} />
                        <p>Describe a task. The agent reads, edits and runs commands in {workspaceName}.</p>
                    </div>
                )}
                {messages.map((message) => {
                    if (isUserMessage(message)) {
                        return (
                            <div key={message.id} className="htp-msg htp-msg--user">
                                <div className="htp-msg__bubble">
                                    {message.content.parts.map((part, index) =>
                                        part.type === 'text' ? <Markdown key={index} text={part.text} /> : null,
                                    )}
                                </div>
                            </div>
                        );
                    }
                    if (message.role === 'assistant') {
                        return (
                            <AssistantMessage key={message.id} app={app} message={message} suspended={suspendedIds} />
                        );
                    }
                    if (message.role === 'signal') {
                        return (
                            <div key={message.id} className="htp-msg htp-msg--signal">
                                <Icon name="pin" size={12} /> Additional context was added to this turn
                            </div>
                        );
                    }
                    return null;
                })}
                {subagents.map((state, index) => (
                    <SubagentCard key={index} state={state} />
                ))}
                {view.runError && (
                    <Alert tone="error" title="The run stopped">
                        <pre className="htp-pre htp-pre--scroll">{view.runError}</pre>
                    </Alert>
                )}
                {approvals.map((approval) => (
                    <ApprovalCard
                        key={approval.toolCallId}
                        invocation={approval}
                        policy={view.permissions.categories?.mcp}
                        onReject={() => void connection.reject(approval.toolCallId)}
                        onApprove={(always) =>
                            void connection.approve(approval.toolCallId, { alwaysAllowCategory: always })
                        }
                    />
                ))}
                {suspensions.map((suspension) => {
                    if (suspension.toolName === 'ask_user') {
                        return (
                            <QuestionCard
                                key={suspension.toolCallId}
                                payload={suspension.suspendPayload as QuestionPayload}
                                onSubmit={(answer) => void connection.respond(suspension.toolCallId, answer)}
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
                                onDecide={(action, feedback) =>
                                    void connection.respond(suspension.toolCallId, { action, feedback })
                                }
                            />
                        );
                    }
                    return (
                        <Alert
                            key={suspension.toolCallId}
                            tone="warning"
                            title={`${suspension.toolName} is waiting for you`}
                        >
                            <pre className="htp-pre">{JSON.stringify(suspension.suspendPayload, null, 2)}</pre>
                            <div className="htp-row">
                                <button
                                    type="button"
                                    className="cyber-btn cyber-btn--sm cyber-btn--filled"
                                    onClick={() => void connection.respond(suspension.toolCallId, 'Yes')}
                                >
                                    Continue
                                </button>
                                <button
                                    type="button"
                                    className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                                    onClick={() => void connection.respond(suspension.toolCallId, 'No')}
                                >
                                    Decline
                                </button>
                            </div>
                        </Alert>
                    );
                })}
                <TaskList tasks={display?.tasks ?? []} />
                <FollowUps items={queued} />
                {view.running && (
                    <div className="htp-working">
                        <Spinner />
                        {toolsRunning ? 'Running tools…' : 'Thinking…'}
                        {typeof totalTokens === 'number' && (
                            <span className="htp-text-muted">{totalTokens.toLocaleString()} tokens</span>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
}
