import { z } from 'zod';

const nonempty = z.string().trim().min(1);
const optionalText = z.string().trim().optional();
const modelId = nonempty
    .regex(/^[^/\s]+\/[^/\s]\S*$/u, 'Use an exact provider/model ID')
    .refine((id) => !/^(?:router|model-router)(?:[:/])/iu.test(id), 'Model routers cannot reference other routers');
const route = z.strictObject({
    name: nonempty,
    model: z.union([modelId, z.array(modelId).min(1)]),
    effort: nonempty.optional(),
    when: optionalText,
    examples: z.array(z.string().trim()).optional(),
    guidance: optionalText,
});

/** Shared by discovery, the management API and the structured editor. */
export const modelRouterDocumentSchema = z
    .strictObject({
        version: z.literal(1),
        'display-name': nonempty,
        description: optionalText,
        switching: z.union([z.boolean(), z.enum(['fixed', 'first-turn', 'auto', 'mid-turn'])]).default(false),
        guidance: optionalText,
        routes: z.array(route).min(1).max(10),
    })
    .superRefine(({ routes }, context) => {
        const names = new Set<string>();
        routes.forEach((candidate, index) => {
            if (names.has(candidate.name)) {
                context.addIssue({ code: 'custom', path: ['routes', index, 'name'], message: 'Duplicate route name' });
            }

            names.add(candidate.name);

            if (routes.length > 1 && !candidate.when) {
                context.addIssue({
                    code: 'custom',
                    path: ['routes', index, 'when'],
                    message: 'Required for multiple routes',
                });
            }
        });
    });

export type ModelRouterDocument = z.infer<typeof modelRouterDocumentSchema>;

export interface SaveModelRouterRequest {
    /** New router filename stem; creation always uses the personal Agents directory. */
    name?: string;
    /** Existing personal router path. */
    path?: string;
    document: ModelRouterDocument;
    /** Original document for optimistic concurrency when editing an existing file. */
    expected?: ModelRouterDocument;
}
