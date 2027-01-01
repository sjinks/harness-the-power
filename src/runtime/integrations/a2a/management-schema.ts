import { z } from 'zod';
import { A2A_LIMITS, agentIdSchema, labelSchema, publicationSchema } from './ledger.js';

export const configurationSchema = z.object({ enabled: z.boolean(), requireAuthentication: z.boolean() }).strict();
export const publishSchema = publicationSchema.omit({ active: true }).strict();
export const issueSchema = z
    .object({
        name: labelSchema,
        agentIds: z.array(agentIdSchema).min(1).max(A2A_LIMITS.publications),
    })
    .strict();
