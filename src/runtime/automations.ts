import type { AnySchedule, WorkflowSchedule } from '@mastra/core/schedules';
import type { Mastra } from '@mastra/core/mastra';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import type { CreateScheduleRequest, ScheduleInfo } from '../shared/protocol.js';
import type { Logger } from './log.js';
import { WorkspaceManager } from './workspaces.js';

export const AUTOMATION_WORKFLOW_ID = 'htp-automation';

/** What a scheduled fire hands to the session: where to post and what to say. */
export const automationInputSchema = z.object({
    workspacePath: z.string().optional(),
    threadId: z.string(),
    prompt: z.string(),
});

const automationOutputSchema = z.object({ started: z.boolean() });

/**
 * The workflow behind every automation. Each fire goes through the AgentController session rather than a bare
 * agent run, so automations get the same tools, instructions and permission prompts as an interactive turn.
 */
export function createAutomationWorkflow(post: (input: z.infer<typeof automationInputSchema>) => Promise<boolean>) {
    const postToSession = createStep({
        id: 'post-to-session',
        inputSchema: automationInputSchema,
        outputSchema: automationOutputSchema,
        execute: async ({ inputData }) => ({ started: await post(inputData) }),
    });

    return createWorkflow({
        id: AUTOMATION_WORKFLOW_ID,
        description: 'Posts a scheduled prompt into a harness session.',
        inputSchema: automationInputSchema,
        outputSchema: automationOutputSchema,
        steps: [postToSession],
    })
        .then(postToSession)
        .commit();
}

const scheduleIdentitySchema = automationInputSchema.pick({ workspacePath: true, threadId: true }).partial();
const schedulePromptSchema = automationInputSchema.pick({ prompt: true }).partial();

function isAutomationSchedule(row: AnySchedule | null): row is WorkflowSchedule {
    return row?.workflowId === AUTOMATION_WORKFLOW_ID;
}

function scheduleInput(row: WorkflowSchedule) {
    const identity = scheduleIdentitySchema.safeParse(row.inputData ?? {});
    const prompt = schedulePromptSchema.safeParse(row.inputData ?? {});

    return { ...identity.data, ...prompt.data };
}

function iso(value: Date | string | number | null | undefined): string | undefined {
    if (value === null || value === undefined || value === '') {
        return undefined;
    }

    const date = value instanceof Date ? value : new Date(value);

    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** Automations on top of Mastra schedules: each one owns a session in a workspace and posts its prompt there. */
export class AutomationService {
    readonly #mastra: Mastra;
    readonly #workspaces: WorkspaceManager;
    readonly #log: Logger;

    public constructor(mastra: Mastra, workspaces: WorkspaceManager, log: Logger) {
        this.#mastra = mastra;
        this.#workspaces = workspaces;
        this.#log = log;
    }

    public register(): void {
        const workflow = createAutomationWorkflow(async (input) => {
            const workspace = input.workspacePath
                ? this.#workspaces.find(input.workspacePath)
                : this.#workspaces.quick();

            if (!workspace) {
                this.#log.warn('Automation fired for a workspace that is not open', {
                    workspacePath: input.workspacePath,
                });

                return false;
            }

            const session = await WorkspaceManager.resume(workspace, input.threadId);

            if (!session) {
                this.#log.warn('Automation fired for a session that no longer exists', { threadId: input.threadId });

                return false;
            }

            if (session.run.isRunning()) {
                this.#log.info('Automation skipped because its session is still running', { threadId: input.threadId });

                return false;
            }

            await this.#workspaces.announce(input.workspacePath, session, input.prompt);
            await session.sendMessage({ content: input.prompt });

            return true;
        });

        this.#mastra.addWorkflow(workflow);
    }

    public async list(): Promise<ScheduleInfo[]> {
        const rows = await this.#mastra.schedules.list({
            workflowId: AUTOMATION_WORKFLOW_ID,
            status: 'active',
        });
        const paused = await this.#mastra.schedules.list({
            workflowId: AUTOMATION_WORKFLOW_ID,
            status: 'paused',
        });

        return [...rows, ...paused]
            .filter(isAutomationSchedule)
            .map((row) => AutomationService.#view(row))
            .sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''));
    }

    /** Latest of two epoch times, as an ISO date; `undefined` when there is none. */
    static #lastRun(row: WorkflowSchedule): string | undefined {
        const manual = typeof row.metadata?.lastManualRunAt === 'number' ? row.metadata.lastManualRunAt : undefined;
        const times = [row.lastFireAt, manual].filter((time): time is number => typeof time === 'number' && time > 0);

        return times.length > 0 ? iso(Math.max(...times)) : undefined;
    }

    static #view(row: WorkflowSchedule): ScheduleInfo {
        const input = scheduleInput(row);

        return {
            id: row.id,
            name: typeof row.metadata?.name === 'string' && row.metadata.name !== '' ? row.metadata.name : 'Automation',
            prompt: input.prompt ?? '',
            cron: row.cron,
            status: row.status === 'paused' || row.status === 'completed' ? row.status : 'active',
            workspacePath: input.workspacePath,
            threadId: input.threadId,
            createdAt: iso(row.createdAt),
            updatedAt: iso(row.updatedAt),
            lastRunAt: AutomationService.#lastRun(row),
            nextRunAt: iso(row.nextFireAt) ?? iso(row.runAt),
        };
    }

    public async create(request: CreateScheduleRequest): Promise<ScheduleInfo> {
        const session = await this.#workspaces.createSession({
            workspacePath: request.workspacePath,
            modeId: request.modeId,
            modelId: request.modelId,
            permissions: request.permissions,
        });
        const workspace = request.workspacePath
            ? this.#workspaces.find(request.workspacePath)
            : this.#workspaces.quick();

        if (workspace) {
            const live = await workspace.built.controller.getSession(session.id);

            if (live) {
                await live.thread.rename({ title: request.name });
                await live.thread.setSetting({ key: 'htpSnippet', value: true });
                await live.thread.setSetting({ key: 'htpTitled', value: true });
            }
        }

        const timing = request.runAt ? { runAt: new Date(request.runAt) } : { cron: request.cron };
        const row = await this.#mastra.schedules.create({
            workflowId: AUTOMATION_WORKFLOW_ID,
            ...timing,
            inputData: { workspacePath: request.workspacePath, threadId: session.id, prompt: request.prompt },
            metadata: { name: request.name },
        });

        return AutomationService.#view(row);
    }

    public async pause(id: string): Promise<void> {
        await this.#mastra.schedules.pause(id);
    }

    public async resume(id: string): Promise<void> {
        await this.#mastra.schedules.resume(id);
    }

    public async runNow(id: string): Promise<void> {
        await this.#mastra.schedules.run(id);
        // A run on demand bypasses the scheduler, which is the only thing that records when a schedule last fired.
        const row = await this.#mastra.schedules.get(id);

        if (isAutomationSchedule(row)) {
            await this.#mastra.schedules.update(id, { metadata: { ...row.metadata, lastManualRunAt: Date.now() } });
        }
    }

    public async remove(id: string): Promise<void> {
        const row = await this.#mastra.schedules.get(id);
        await this.#mastra.schedules.delete(id);
        const input = isAutomationSchedule(row) ? scheduleInput(row) : {};
        const threadId = input.threadId;

        if (threadId) {
            await this.#workspaces.markDone(input.workspacePath, threadId, true).catch(() => undefined);
        }
    }
}
