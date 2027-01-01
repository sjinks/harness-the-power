import { useEffect, useRef, useState } from 'react';
import type { PermissionPolicyView } from '../../../shared/protocol';
import { EXTERNAL_FILE_TOOLS } from '../../../shared/external-file-tools';
import { MCP_SKILL_TOOL } from '../../../shared/mcp-skills';
import type { SessionConnection } from '../../hooks/useSession';
import { errorMessage } from '../../lib/format';
import type { AppController } from '../../state/controller';
import { Markdown } from '../Markdown';
import type { SessionActionGuard } from '../RunStops';
import { Alert, Icon, Spinner } from '../ui';

export interface Approval {
    toolCallId: string;
    toolName: string;
    args: unknown;
}

export interface Suspension extends Approval {
    suspendPayload: unknown;
}

export function ApprovalCard({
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

export function SuspensionDecisionCard({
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

export function PlanCard({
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
