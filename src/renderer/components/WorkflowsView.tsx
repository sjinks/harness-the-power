import { useEffect, useRef, useState } from 'react';
import { type WorkflowDefinition, type WorkflowRun, workflowActive } from '../../shared/workflows';
import { workspaceName } from '../state/app';
import type { AppController } from '../state/controller';
import { useStore } from '../state/store';
import { errorMessage } from '../lib/format';

function RunDetails({
    run,
    cancel,
    busy,
}: {
    readonly run: WorkflowRun;
    readonly cancel: () => void;
    readonly busy: boolean;
}) {
    return (
        <li className="htp-automations__item cyber-card">
            <div className="htp-automations__head">
                <strong>{run.definition.name}</strong>
                <span>{run.state}</span>
            </div>
            <p>{new Date(run.createdAt).toLocaleString()}</p>
            <ol>
                {run.steps.map((step) => (
                    <li key={step.id}>
                        {step.name}: {step.state}
                        {step.artifacts.map((artifact) => (
                            <dl key={artifact.id}>
                                <dt>Branch</dt>
                                <dd>{artifact.branch ?? 'Detached or unborn'}</dd>
                                <dt>Commit</dt>
                                <dd>{artifact.commit ?? 'No commit'}</dd>
                                <dt>Staged paths</dt>
                                <dd>{artifact.stagedPaths}</dd>
                                <dt>Deleted tracked paths</dt>
                                <dd>{artifact.deletedPaths}</dd>
                                <dt>Untracked paths</dt>
                                <dd>{artifact.untrackedPaths}</dd>
                                <dt>Conflicted paths</dt>
                                <dd>{artifact.conflictedPaths}</dd>
                            </dl>
                        ))}
                    </li>
                ))}
            </ol>
            <details>
                <summary>Run log</summary>
                <ol>
                    {run.events.map((event) => (
                        <li key={event.id}>
                            {new Date(event.at).toLocaleTimeString()} · {event.message}
                        </li>
                    ))}
                </ol>
            </details>
            {workflowActive(run.state) && (
                <button className="cyber-btn" disabled={busy} onClick={cancel}>
                    Cancel run
                </button>
            )}
        </li>
    );
}

export function WorkflowsView({
    app,
    workspacePath,
    active,
}: {
    readonly app: AppController;
    readonly workspacePath: string;
    readonly active: boolean;
}) {
    const workspace = useStore(app.store).workspaces.find((entry) => entry.path === workspacePath);
    const [templates, setTemplates] = useState<WorkflowDefinition[]>([]);
    const [runs, setRuns] = useState<WorkflowRun[]>([]);
    const [more, setMore] = useState(false);
    const [offset, setOffset] = useState(0);
    const [error, setError] = useState<string>();
    const [busy, setBusy] = useState(false);
    const [refresh, setRefresh] = useState(0);
    const inFlight = useRef(false);
    const pending = useRef<{ id: string; workflow: string; version: number } | undefined>(undefined);
    const open = !!workspace;
    useEffect(() => {
        if (!active || !open) {
            return undefined;
        }

        let disposed = false;
        let loading = false;
        const load = async () => {
            if (loading) {
                return;
            }

            loading = true;

            try {
                const [definitions, history] = await Promise.all([
                    app.api.workflowDefinitions(workspacePath),
                    app.api.workflowRuns(workspacePath, offset),
                ]);

                if (!disposed) {
                    setTemplates(definitions);
                    setRuns(history.runs);
                    setMore(history.hasMore);
                }
            } catch (cause) {
                if (!disposed) {
                    setError(errorMessage(cause));
                }
            } finally {
                // eslint-disable-next-line require-atomic-updates -- The closure admits only one in-flight load.
                loading = false;
            }
        };

        void load();
        const timer = setInterval(() => {
            void load();
        }, 1500);

        return () => {
            disposed = true;
            clearInterval(timer);
        };
    }, [app, workspacePath, active, open, offset, refresh]);

    async function perform(action: () => Promise<void>) {
        if (inFlight.current) {
            return;
        }

        inFlight.current = true;
        setBusy(true);
        setError(undefined);

        try {
            await action();
            setRefresh((value) => value + 1);
        } catch (cause) {
            setError(errorMessage(cause));
        } finally {
            // eslint-disable-next-line require-atomic-updates -- perform admits only one operation at a time.
            inFlight.current = false;
            setBusy(false);
        }
    }

    if (!workspace) {
        return (
            <div className="htp-view">
                <p>This workspace is closed. Reopen it to view or run workflows.</p>
            </div>
        );
    }

    return (
        <div className="htp-view htp-automations">
            <h2>Workflows &amp; runs</h2>
            <p>
                {workspaceName(workspacePath)} · {workspacePath}
            </p>
            <p>
                Host read-only Git metadata. No agent shell, sandbox execution, model calls, or workspace file writes.
                Unstaged modifications are not inspected; counts do not establish a clean worktree.
            </p>
            {!workspace.trusted && <p>Trust this workspace before running a workflow.</p>}
            {error && <p role="alert">{error}</p>}
            <h3>Workflows</h3>
            <ul className="htp-automations__list">
                {templates.map((template) => (
                    <li className="htp-automations__item cyber-card" key={template.id}>
                        <strong>{template.name}</strong>
                        <p>{template.description}</p>
                        <button
                            className="cyber-btn"
                            disabled={busy || !workspace.trusted}
                            onClick={() => {
                                void perform(async () => {
                                    if (
                                        pending.current?.workflow !== template.id ||
                                        pending.current.version !== template.version
                                    ) {
                                        pending.current = {
                                            id: crypto.randomUUID(),
                                            workflow: template.id,
                                            version: template.version,
                                        };
                                    }

                                    await app.api.startWorkflow({
                                        requestId: pending.current.id,
                                        workspacePath,
                                        workflowId: template.id,
                                        version: template.version,
                                    });
                                    // eslint-disable-next-line require-atomic-updates -- perform excludes competing requests.
                                    pending.current = undefined;
                                    setOffset(0);
                                });
                            }}
                        >
                            Run workflow
                        </button>
                    </li>
                ))}
            </ul>
            <div className="htp-automations__head">
                <h3>Runs</h3>
                <button className="cyber-btn" onClick={() => setRefresh((value) => value + 1)}>
                    Refresh
                </button>
            </div>
            {runs.length === 0 && <p>No runs on this page.</p>}
            <ul className="htp-automations__list">
                {runs.map((run) => (
                    <RunDetails
                        key={run.id}
                        run={run}
                        busy={busy}
                        cancel={() => {
                            void perform(async () => {
                                await app.api.cancelWorkflow(workspacePath, run.id);
                            });
                        }}
                    />
                ))}
            </ul>
            <button
                className="cyber-btn"
                disabled={!offset}
                onClick={() => setOffset((value) => Math.max(0, value - 50))}
            >
                Previous page
            </button>
            <button className="cyber-btn" disabled={!more} onClick={() => setOffset((value) => value + 50)}>
                Next page
            </button>
        </div>
    );
}
