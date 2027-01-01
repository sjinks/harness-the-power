import { useSyncExternalStore } from 'react';
import { currentRunStop } from '../../shared/run-status';
import { fileLinkLocation, parseFileLink, resolveFileLinkPath } from '../../shared/file-links';
import type { DisplayState, SessionConnection, SessionViewState } from '../hooks/useSession';
import { isUserMessage, userMessageImages, userMessageTextParts } from '../lib/messages';
import type { AppController } from '../state/controller';
import { RunStopNotice, RunStops, type SessionActionGuard } from './RunStops';
import { Markdown } from './Markdown';
import { Alert, Icon, Spinner } from './ui';
import {
    type Approval,
    ApprovalCard,
    PlanCard,
    type Suspension,
    SuspensionDecisionCard,
} from './transcript/DecisionCards';
import { HandoffCard } from './transcript/HandoffCard';
import { AssistantMessage, CopyMessageButton, MessageTimestamp } from './transcript/Messages';
import { QuestionCard, type QuestionPayload } from './transcript/QuestionCard';
import { SubagentCard, tokenSummary } from './transcript/SubagentCard';
import { FollowUps, TaskList } from './transcript/TimelineFooter';
import { useTranscriptTimeline } from './transcript/useTranscriptTimeline';
import { useTranscriptScroll } from './transcript/useTranscriptScroll';

interface TranscriptProps {
    readonly app: AppController;
    readonly connection: SessionConnection;
    readonly view: SessionViewState;
}

/** The conversation: stored messages, the run in flight, and the cards that need the user's decision. */
export function Transcript({ app, connection, view }: TranscriptProps): React.ReactNode {
    const isSessionActionPending = (): boolean => app.state.sessionActions.has(connection.threadId);
    const sessionAction: SessionActionGuard = {
        pending: useSyncExternalStore(app.store.subscribe, isSessionActionPending, isSessionActionPending),
        isPending: isSessionActionPending,
    };
    const display: DisplayState | null = view.display;
    const { liveIds, routedMessages, messages, delegationOwners, activeSubagents, timeline } =
        useTranscriptTimeline(view);
    const approvals = Object.values(display?.pendingApprovals ?? {}) as Approval[];
    const suspensions = Object.values(display?.pendingSuspensions ?? {}) as Suspension[];
    const latestRun = view.runStatus?.current;
    const handoff = latestRun?.state === 'complete' && latestRun.modeId === view.modeId ? latestRun.handoff : undefined;
    const suspendedIds = new Set(suspensions.map((suspension) => suspension.toolCallId));
    const toolsRunning = Object.values(display?.activeTools ?? {}).some((tool) => tool.status === 'running');
    const usage = display?.tokenUsage;
    const tokens = usage?.totalTokens ? tokenSummary(usage) : '';
    const workspaceName = connection.workspacePath?.slice(connection.workspacePath.lastIndexOf('/') + 1) ?? 'this chat';

    const { transcript, content, syncScroll } = useTranscriptScroll(timeline, view.status);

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
