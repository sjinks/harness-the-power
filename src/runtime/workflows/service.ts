import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
    type WorkflowRun,
    type WorkflowStart,
    type WorkflowState,
    workflowActive,
    workflowArtifactSchema,
} from '../../shared/workflows.js';
import { runtimeEvents } from '../events.js';
import type { Logger } from '../log.js';
import { RouteError } from '../util.js';
import type { OpenWorkspace, WorkspaceManager } from '../workspaces.js';
import type { WorkflowRegistry } from './registry.js';
import { repositoryPreflight } from './repository-preflight.js';
import { PreflightFailure } from './repository-metadata.js';
import { WorkflowRunStore } from './run-store.js';

interface Stop {
    state: 'cancelled' | 'interrupted';
    message: string;
}
interface ActiveRun {
    readonly workspace: OpenWorkspace;
    readonly abort: AbortController;
    task?: Promise<void>;
    stop?: Stop;
}

function recordEvent(run: WorkflowRun, message: string, stepId?: string): void {
    const at = new Date().toISOString();
    run.updatedAt = at;
    run.events.push({ id: randomUUID(), at, message, stepId });
}

function finishRun(run: WorkflowRun, state: Exclude<WorkflowState, 'pending' | 'running'>, message: string): void {
    run.state = state;
    recordEvent(run, message);

    for (const step of run.steps) {
        if (step.state === 'running') {
            step.state = state === 'succeeded' ? 'succeeded' : state;
            step.finishedAt = run.updatedAt;
        } else if (step.state === 'pending') {
            step.state = 'skipped';
            step.finishedAt = run.updatedAt;
        }
    }
}

/** Host owns all admission, durable lifecycle and resource access. No plugin
 * receives a workspace manager, arbitrary shell, service locator or credentials. */
export class WorkflowService {
    readonly #active = new Map<string, ActiveRun>();
    readonly #workspaceRuns = new Map<string, string>();
    readonly #launches = new Map<string, Promise<WorkflowRun>>();
    readonly #unsubscribe: () => void;
    #closing: Promise<void> | undefined;

    private constructor(
        private readonly dataDir: string,
        private readonly registry: WorkflowRegistry,
        private readonly store: WorkflowRunStore,
        private readonly workspaces: WorkspaceManager,
        private readonly log: Logger,
    ) {
        this.#unsubscribe = runtimeEvents.on((event) => {
            if (event.type !== 'workspaces-changed') {
                return;
            }

            for (const active of this.#active.values()) {
                if (!this.#stillAuthorized(active)) {
                    WorkflowService.#stop(active, {
                        state: 'interrupted',
                        message: 'The workspace was closed or its trust was revoked.',
                    });
                }
            }
        });
    }

    public static async open(
        dataDir: string,
        registry: WorkflowRegistry,
        workspaces: WorkspaceManager,
        log: Logger,
    ): Promise<WorkflowService> {
        const store = await WorkflowRunStore.open(dataDir);

        try {
            for (const run of await store.unfinished()) {
                const previous = run.state;
                finishRun(
                    run,
                    'interrupted',
                    'The previous runtime stopped before recording completion. Start a new run to retry.',
                );
                await store.update(run, previous);
            }

            return new WorkflowService(dataDir, registry, store, workspaces, log);
        } catch (error) {
            store.close();

            throw error;
        }
    }

    public definitions(workspacePath: string) {
        this.#workspace(workspacePath);

        return this.registry.list();
    }

    #workspace(path: string): OpenWorkspace {
        const workspace = this.workspaces.find(path);

        if (!workspace?.path || workspace.path !== path) {
            throw new RouteError('Open this workspace before viewing its workflows.', 404);
        }

        return workspace;
    }

    public list(path: string, offset: number) {
        this.#workspace(path);

        return this.store.list(path, offset);
    }

    async #ownedRun(path: string, id: string): Promise<WorkflowRun> {
        this.#workspace(path);
        const run = await this.store.get(id);

        if (run?.workspacePath !== path) {
            throw new RouteError('Workflow run not found in this workspace.', 404);
        }

        return run;
    }

    public get(path: string, id: string): Promise<WorkflowRun> {
        return this.#ownedRun(path, id);
    }

    static #sameRequest(run: WorkflowRun, request: WorkflowStart): WorkflowRun {
        if (
            run.workspacePath !== request.workspacePath ||
            run.definition.id !== request.workflowId ||
            run.definition.version !== request.version
        ) {
            throw new RouteError('This run request ID belongs to a different workflow or workspace.', 409);
        }

        return run;
    }

    public async start(request: WorkflowStart): Promise<WorkflowRun> {
        this.#workspace(request.workspacePath);

        if (this.#closing !== undefined) {
            throw new RouteError('Runtime is stopping.', 503);
        }

        const existing = this.#launches.get(request.requestId);

        if (existing !== undefined) {
            return WorkflowService.#sameRequest(await existing, request);
        }

        const launch = this.#launch(request);
        this.#launches.set(request.requestId, launch);

        try {
            return await launch;
        } finally {
            this.#launches.delete(request.requestId);
        }
    }

    async #launch(request: WorkflowStart): Promise<WorkflowRun> {
        const existing = await this.store.get(request.requestId);

        if (existing !== undefined) {
            return WorkflowService.#sameRequest(existing, request);
        }

        const workspace = this.#workspace(request.workspacePath);
        const workflow = this.registry.get(request.workflowId);

        if (!workspace.trusted) {
            throw new RouteError('Trust this workspace before running a workflow.', 403);
        }

        if (workflow?.definition.version !== request.version) {
            throw new RouteError('This workflow version is unavailable. Refresh the workflow list.', 409);
        }

        if (this.#closing !== undefined) {
            throw new RouteError('Runtime is stopping.', 503);
        }

        if (this.#workspaceRuns.has(request.workspacePath) || this.#workspaceRuns.size >= 4) {
            throw new RouteError('Wait for active workflows before starting another run.', 409);
        }

        const now = new Date().toISOString();
        const run: WorkflowRun = {
            id: request.requestId,
            workspacePath: request.workspacePath,
            definition: workflow.definition,
            state: 'pending',
            createdAt: now,
            updatedAt: now,
            steps: workflow.definition.steps.map((step) => ({ ...step, state: 'pending', artifacts: [] })),
            events: [{ id: randomUUID(), at: now, message: 'Run created.' }],
        };

        this.#workspaceRuns.set(request.workspacePath, run.id);

        try {
            if (!(await this.store.insert(run))) {
                const saved = await this.store.get(run.id);

                if (!saved) {
                    throw new Error('The workflow request could not be reserved.');
                }

                this.#workspaceRuns.delete(request.workspacePath);

                return WorkflowService.#sameRequest(saved, request);
            }
        } catch (error) {
            this.#workspaceRuns.delete(request.workspacePath);

            throw error;
        }

        const active: ActiveRun = { workspace, abort: new AbortController() };
        this.#active.set(run.id, active);
        active.task = this.#execute(run, active, workflow.steps).finally(() => {
            this.#active.delete(run.id);
            this.#workspaceRuns.delete(run.workspacePath);
        });

        return structuredClone(run);
    }

    #stillAuthorized(active: ActiveRun): boolean {
        return (
            !!active.workspace.path &&
            active.workspace.trusted &&
            this.workspaces.find(active.workspace.path) === active.workspace
        );
    }

    #authorize(active: ActiveRun): void {
        if (this.#closing !== undefined || !this.#stillAuthorized(active)) {
            WorkflowService.#stop(active, {
                state: 'interrupted',
                message: 'The runtime or trusted workspace is no longer available.',
            });
        }

        active.abort.signal.throwIfAborted();
    }

    static #stop(active: ActiveRun, stop: Stop): void {
        if (!active.stop) {
            active.stop = stop;
            active.abort.abort(new Error(stop.message));
        }
    }

    async #change(run: WorkflowRun, change: (next: WorkflowRun) => void): Promise<WorkflowRun> {
        const next = structuredClone(run);
        change(next);
        await this.store.update(next, run.state);

        return next;
    }

    async #execute(
        initial: WorkflowRun,
        active: ActiveRun,
        steps: NonNullable<ReturnType<WorkflowRegistry['get']>>['steps'],
    ): Promise<void> {
        let run = initial;

        try {
            this.#authorize(active);
            run = await this.#change(run, (next) => {
                next.state = 'running';
                recordEvent(next, 'Host read-only workflow started.');
            });

            for (const [index, step] of steps.entries()) {
                this.#authorize(active);
                run = await this.#change(run, (next) => {
                    recordEvent(next, 'Step started.', step.id);
                    next.steps[index].state = 'running';
                    next.steps[index].startedAt = next.updatedAt;
                });
                this.#authorize(active);
                const artifacts = z
                    .array(workflowArtifactSchema)
                    .max(4)
                    .parse(
                        await step.execute({
                            signal: active.abort.signal,
                            repositoryPreflight: () =>
                                repositoryPreflight(
                                    initial.workspacePath,
                                    active.abort.signal,
                                    () => this.#authorize(active),
                                    this.dataDir,
                                ),
                        }),
                    );

                if (new Set(artifacts.map((artifact) => artifact.id)).size !== artifacts.length) {
                    throw new Error('Duplicate workflow artifact identity.');
                }

                this.#authorize(active);
                run = await this.#change(run, (next) => {
                    recordEvent(next, 'Step completed.', step.id);
                    next.steps[index].state = 'succeeded';
                    next.steps[index].finishedAt = next.updatedAt;
                    next.steps[index].artifacts = artifacts;
                });
            }

            this.#authorize(active);
            await this.#change(run, (next) => finishRun(next, 'succeeded', 'Run completed.'));
        } catch (error) {
            const state = active.stop?.state ?? 'failed';
            const message =
                active.stop?.message ??
                (error instanceof PreflightFailure
                    ? error.message
                    : 'Workflow execution failed. Start a new run to retry.');

            try {
                const saved = await this.store.get(initial.id);

                if (saved && workflowActive(saved.state)) {
                    await this.#change(saved, (next) => finishRun(next, state, message));
                }
            } catch {
                // Never claim a terminal result that could not be persisted.
                // A later startup marks the unfinished record interrupted.
                this.log.error('Could not persist workflow completion.', { runId: initial.id });
            }
        }
    }

    public async cancel(path: string, id: string): Promise<WorkflowRun> {
        await this.#launches.get(id)?.catch(() => undefined);
        const run = await this.#ownedRun(path, id);

        if (!workflowActive(run.state)) {
            return run;
        }

        const active = this.#active.get(id);

        if (!active) {
            throw new RouteError(
                'Run execution is unavailable. Restart the runtime to reconcile the interrupted record.',
                409,
            );
        }

        WorkflowService.#stop(active, { state: 'cancelled', message: 'Run cancelled by the user.' });
        await active.task;

        return this.#ownedRun(path, id);
    }

    public close(): Promise<void> {
        this.#closing ??= (async () => {
            this.#unsubscribe();
            await Promise.allSettled(this.#launches.values());

            for (const active of this.#active.values()) {
                WorkflowService.#stop(active, {
                    state: 'interrupted',
                    message: 'The runtime stopped before the run completed.',
                });
            }

            await Promise.allSettled(
                [...this.#active.values()].flatMap((active) => (active.task !== undefined ? [active.task] : [])),
            );
            this.store.close();
        })();

        return this.#closing;
    }
}
