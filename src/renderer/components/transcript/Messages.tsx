import type { MastraDBMessage, MastraMessagePart } from '@mastra/client-js';
import type { SubagentUsage } from '../../../shared/token-usage';
import type { DisplayState } from '../../hooks/useSession';
import { truncate } from '../../lib/format';
import type { AppController } from '../../state/controller';
import { Markdown } from '../Markdown';
import { Icon, IconButton } from '../ui';
import { Collapsible } from './Collapsible';
import { SubagentCard } from './SubagentCard';
import { ToolCard } from './ToolCard';
import { delegationArgs, statusLabel, textOf, toolCallIdOf } from './tool-presentation';

const MESSAGE_TIME = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' });

const MESSAGE_TIME_DETAIL = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'long' });

type ReasoningPart = Extract<MastraMessagePart, { type: 'reasoning' }>;

type ActiveSubagents = DisplayState['activeSubagents'];

function reasoningText(part: Partial<ReasoningPart>): string | undefined {
    return part.reasoning?.trim()
        ? part.reasoning
        : part.details?.flatMap((detail) => (detail.type === 'text' ? [detail.text] : [])).join('');
}

export function MessageTimestamp({ createdAt }: { readonly createdAt: Date }): React.ReactNode {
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

export function CopyMessageButton({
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

export function AssistantMessage({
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
    readonly routingDecision?: import('../../../shared/model-router').ModelRouterDecision;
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
