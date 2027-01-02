import { type WorkflowArtifact, type WorkflowDefinition, workflowDefinitionSchema } from '../../shared/workflows.js';
import { type BuiltinPluginId, addBuiltinPluginId } from '../plugins/registry.js';

/** Only host-authorized, narrow operations are exposed to a built-in workflow. */
export interface WorkflowStepContext {
    readonly signal: AbortSignal;
    readonly repositoryPreflight: () => Promise<WorkflowArtifact>;
}

export interface WorkflowStepContribution {
    readonly id: string;
    readonly name: string;
    readonly execute: (context: WorkflowStepContext) => Promise<readonly WorkflowArtifact[]>;
}

export interface WorkflowContribution {
    readonly id: string;
    readonly version: number;
    readonly name: string;
    readonly description: string;
    readonly executionContext: 'host-readonly';
    readonly steps: readonly WorkflowStepContribution[];
}

export interface WorkflowPlugin {
    readonly id: BuiltinPluginId;
    readonly workflows: readonly WorkflowContribution[];
}

export interface RegisteredWorkflow {
    readonly definition: WorkflowDefinition;
    readonly steps: readonly WorkflowStepContribution[];
}

/** Explicit built-in contributions; no dynamic loading or service locator. */
export class WorkflowRegistry {
    readonly #workflows = new Map<string, RegisteredWorkflow>();

    public constructor(plugins: readonly WorkflowPlugin[]) {
        const pluginIds = new Set<BuiltinPluginId>();

        for (const plugin of plugins) {
            addBuiltinPluginId(pluginIds, plugin.id);

            for (const workflow of plugin.workflows) {
                const id = `${plugin.id}/workflow/${workflow.id}`;
                const definition = workflowDefinitionSchema.parse({
                    ...workflow,
                    id,
                    steps: workflow.steps.map(({ id: stepId, name }) => ({ id: stepId, name })),
                });

                if (this.#workflows.has(id)) {
                    throw new Error(`Duplicate workflow ID: ${id}`);
                }

                if (
                    new Set(definition.steps.map((step) => step.id)).size !== definition.steps.length ||
                    workflow.steps.some((step) => typeof step.execute !== 'function')
                ) {
                    throw new Error(`Invalid or duplicate workflow steps in ${id}.`);
                }

                this.#workflows.set(id, { definition, steps: workflow.steps.map((step) => ({ ...step })) });
            }
        }
    }

    public list(): WorkflowDefinition[] {
        return [...this.#workflows.values()].map(({ definition }) => structuredClone(definition));
    }

    public get(id: string): RegisteredWorkflow | undefined {
        const workflow = this.#workflows.get(id);

        return (
            workflow && {
                definition: structuredClone(workflow.definition),
                steps: workflow.steps.map((step) => ({ ...step })),
            }
        );
    }
}
