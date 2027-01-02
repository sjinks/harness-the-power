import type { WorkflowPlugin } from '../workflows/registry.js';

export const softwareFactoryWorkflowPlugin: WorkflowPlugin = {
    id: 'htp.software-factory',
    workflows: [
        {
            id: 'repository-preflight',
            version: 1,
            name: 'Repository preflight',
            description:
                'Inspect the selected Git repository before planning or implementing work. No checkout, file edit, network request or model call.',
            executionContext: 'host-readonly',
            steps: [
                {
                    id: 'inspect-repository',
                    name: 'Inspect Git metadata',
                    execute: async (context) => [await context.repositoryPreflight()],
                },
            ],
        },
    ],
};
