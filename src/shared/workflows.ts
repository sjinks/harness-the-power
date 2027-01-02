import { z } from 'zod';

export const workflowStepId = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u);
const definitionId = z.string().regex(/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+\/workflow\/[a-z][a-z0-9-]{0,63}$/u);
const boundedText = z.string().min(1).max(240);
const timestamp = z.iso.datetime();

export const workflowDefinitionSchema = z.object({
    id: definitionId,
    version: z.number().int().positive(),
    name: boundedText,
    description: z.string().min(1).max(1024),
    executionContext: z.literal('host-readonly'),
    steps: z
        .array(z.object({ id: workflowStepId, name: boundedText }))
        .min(1)
        .max(16),
});
export type WorkflowDefinition = z.infer<typeof workflowDefinitionSchema>;

export const workflowStartSchema = z.strictObject({
    requestId: z.uuid(),
    workspacePath: z.string().min(1).max(4096),
    workflowId: definitionId,
    version: z.number().int().positive(),
});
export type WorkflowStart = z.infer<typeof workflowStartSchema>;

export const workflowArtifactSchema = z.discriminatedUnion('kind', [
    z.object({
        id: z.uuid(),
        kind: z.literal('repository-preflight'),
        branch: z.string().max(1024).nullable(),
        commit: z
            .string()
            .regex(/^[a-f0-9]{40,64}$/u)
            .nullable(),
        stagedPaths: z.number().int().nonnegative(),
        deletedPaths: z.number().int().nonnegative(),
        untrackedPaths: z.number().int().nonnegative(),
        conflictedPaths: z.number().int().nonnegative(),
    }),
]);
export type WorkflowArtifact = z.infer<typeof workflowArtifactSchema>;

export const workflowStateSchema = z.enum(['pending', 'running', 'succeeded', 'failed', 'cancelled', 'interrupted']);
export type WorkflowState = z.infer<typeof workflowStateSchema>;

export const workflowRunSchema = z.object({
    id: z.uuid(),
    workspacePath: z.string().min(1).max(4096),
    definition: workflowDefinitionSchema,
    state: workflowStateSchema,
    createdAt: timestamp,
    updatedAt: timestamp,
    steps: z
        .array(
            z.object({
                id: workflowStepId,
                name: boundedText,
                state: workflowStateSchema.or(z.literal('skipped')),
                startedAt: timestamp.optional(),
                finishedAt: timestamp.optional(),
                artifacts: z.array(workflowArtifactSchema).max(4),
            }),
        )
        .min(1)
        .max(16),
    events: z
        .array(z.object({ id: z.uuid(), at: timestamp, message: boundedText, stepId: workflowStepId.optional() }))
        .max(64),
});
export type WorkflowRun = z.infer<typeof workflowRunSchema>;

export interface WorkflowRunPage {
    runs: WorkflowRun[];
    hasMore: boolean;
}

export const WORKFLOW_PAGE_SIZE = 50;

export function workflowActive(state: WorkflowState): boolean {
    return state === 'pending' || state === 'running';
}
