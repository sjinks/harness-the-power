import { z } from 'zod';
import {
    DEFAULT_MERGERY_ASSIGNMENT_PROMPT,
    MERGERY_INSTRUCTIONS_LIMIT,
    MERGERY_SCRATCH_WORKSPACE,
    type MergeryModeId,
    isMergeryModeId,
} from '../../../shared/mergery.js';

const credential = z
    .string()
    .max(1024)
    .regex(/^[^\r\n\0]*$/u);

export const credentials = z
    .object({
        key: z
            .string()
            .min(1)
            .max(1024)
            .regex(/^[\x21-\x7e]+$/u),
        space: z.union([z.uuid(), z.literal('')]),
        username: credential.regex(/^[^:]*$/u),
        password: credential,
    })
    .refine(({ username, password }) => Boolean(username) === Boolean(password));
const memberId = z.string().min(1).max(128);

export const preferences = z
    .object({
        workspacePath: z.string().max(8192).default(''),
        autoApprove: z.boolean().default(false),
        autoPublish: z.boolean().default(false),
        assignmentPrompt: z.string().max(MERGERY_INSTRUCTIONS_LIMIT).default(DEFAULT_MERGERY_ASSIGNMENT_PROMPT),
        instructions: z.string().max(MERGERY_INSTRUCTIONS_LIMIT).default(''),
        modelId: z.string().max(256),
        routerId: z.string().min(1).max(256).optional(),
        modeId: z.custom<MergeryModeId>(isMergeryModeId),
    })
    .refine(({ routerId, modelId }) => !routerId || !modelId);
const defaultPreferences = {
    workspacePath: '',
    autoApprove: false,
    autoPublish: false,
    assignmentPrompt: DEFAULT_MERGERY_ASSIGNMENT_PROMPT,
    instructions: '',
    modelId: '',
    modeId: 'ask',
} as const;

export const newPairingPreferences = { ...defaultPreferences, workspacePath: MERGERY_SCRATCH_WORKSPACE };
const checkpoint = z.object({
    id: z.uuid(),
    source: z.enum(['General', 'Thread']),
    text: z.string(),
    input: z.string(),
    stage: z.enum(['review', 'working', 'input', 'sharing']),
    revision: z.string().optional(),
    conversation: z.string().max(256).optional(),
    sessionId: z.string().optional(),
    draft: z.string().optional(),
    submissionId: z.uuid(),
});
const profile = z.object({
    login: credentials,
    actor: memberId,
    agent: z.string(),
    space: z.string(),
    audience: z.array(z.object({ id: memberId, name: z.string() })),
    enabled: z.boolean(),
    id: z.uuid().optional(),
    preferences: preferences.default(defaultPreferences),
    job: checkpoint.optional(),
    seen: z.array(z.uuid()).optional(),
});

export const persistedSettings = z.object({
    profiles: z.array(profile),
    globalInstructions: z.string().max(MERGERY_INSTRUCTIONS_LIMIT).default(''),
});

export const members = z.array(
    z.object({ id: memberId, name: z.string(), owner: z.unknown().optional(), revoked: z.unknown().optional() }),
);
export const envelope = z.object({
    actor: memberId,
    scope: z.object({ id: z.uuid(), name: z.string() }).optional(),
    members,
});
export const mention = z.object({
    id: z.uuid(),
    author: memberId,
    text: z.string(),
    viaA2A: z.boolean().optional(),
    at: z.number().optional(),
    mentions: z.array(memberId).optional(),
    progress: z.record(memberId, z.object({ phase: z.string() })).optional(),
});
export const inbox = z.object({
    members: members.optional(),
    chat: z.array(mention).optional(),
    newPosts: z.array(z.string()).optional(),
    pendingMentions: z.array(mention).optional(),
    items: z.array(z.object({ request: z.uuid(), delivery: z.boolean(), status: z.string().optional() })).optional(),
    phase: z.string().optional(),
    work: z
        .object({
            request: z.uuid(),
            from: memberId.optional(),
            thread: z.uuid().optional(),
            revision: z.string().min(1),
            delivery: z.boolean(),
            message: z.object({ text: z.string(), viaA2A: z.boolean().optional() }).loose(),
            detail: z.array(z.unknown()),
            context: z.array(z.unknown()),
            objective: z.unknown().optional(),
            summary: z.unknown().optional(),
            pinned: z.unknown().optional(),
            dependencies: z.unknown().optional(),
        })
        .nullish(),
});

export type Profile = z.infer<typeof profile> & { id: string };
export type Login = Profile['login'];
