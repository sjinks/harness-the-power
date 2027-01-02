import { lstat, mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { Context } from 'hono';
import { z } from 'zod';
import {
    DEFAULT_MERGERY_ASSIGNMENT_PROMPT,
    MERGERY_INPUT_LIMIT,
    MERGERY_INSTRUCTIONS_LIMIT,
    MERGERY_SCRATCH_WORKSPACE,
    type MergeryModeId,
    isMergeryModeId,
} from '../../../shared/mergery.js';
import type { Logger } from '../../log.js';
import { type MergeryWorkspaceSessions, runMergerySession } from './session.js';
import type { MergerySessionState } from './session-state.js';
import type { WorkspaceManager } from '../../workspaces.js';

interface MergeryHttpOptions {
    state: MergerySessionState;
    token: string;
    dataDir: string;
    log: Pick<Logger, 'warn'>;
    getWorkspaces: () => MergeryWorkspaceSessions & Pick<WorkspaceManager, 'models' | 'defaultModel' | 'open'>;
}

/** Register before Mastra's routes; this endpoint owns its explicit authentication. */
export function createMergeryReplyHandler({ state, token, dataDir, log, getWorkspaces }: MergeryHttpOptions) {
    return async (c: Context): Promise<Response> => {
        if (c.req.header('Authorization') !== `Bearer ${token}`) {
            return c.json({ error: 'Unauthorized' }, 401);
        }

        const payload = z
            .object({
                input: z.string().min(1).max(MERGERY_INPUT_LIMIT),
                conversationKey: z
                    .string()
                    .regex(/^[a-f0-9]{64}$/u)
                    .optional(),
                scratchKey: z
                    .string()
                    .regex(/^[a-f0-9]{64}$/u)
                    .optional(),
                workspacePath: z.string().max(8192).default(''),
                instructions: z.string().max(MERGERY_INSTRUCTIONS_LIMIT).default(''),
                globalInstructions: z.string().max(MERGERY_INSTRUCTIONS_LIMIT).default(''),
                assignmentPrompt: z.string().max(MERGERY_INSTRUCTIONS_LIMIT).default(DEFAULT_MERGERY_ASSIGNMENT_PROMPT),
                modelId: z.string().max(256).default(''),
                routerId: z.string().min(1).max(256).optional(),
                modeId: z.custom<MergeryModeId>(isMergeryModeId).default('ask'),
            })
            .refine(({ routerId, modelId }) => !routerId || !modelId)
            .refine(
                ({ workspacePath, scratchKey }) => workspacePath !== MERGERY_SCRATCH_WORKSPACE || Boolean(scratchKey),
            )
            .safeParse(await c.req.json().catch(() => undefined));

        if (!payload.success) {
            log.warn('Invalid Mergery assignment', {
                issues: payload.error.issues.map(({ path, code }) => ({ path: path.map(String).join('.'), code })),
            });

            return c.json({ error: 'Invalid Mergery assignment settings.' }, 400);
        }

        const workspaces = getWorkspaces();
        let modelId = '';
        const { routerId } = payload.data;

        if (!routerId) {
            const catalog = await workspaces.models({ timeoutMs: 5000 });
            modelId = (payload.data.modelId || workspaces.defaultModel()) ?? '';

            if (!modelId) {
                return c.json({ error: 'Configure a default model first' }, 503);
            }

            if (!catalog.some(({ id, hasApiKey }) => id === modelId && hasApiKey)) {
                return c.json({ error: 'The selected model is unavailable' }, 422);
            }
        }

        let scratch;

        if (payload.data.workspacePath === MERGERY_SCRATCH_WORKSPACE) {
            try {
                const root = join(await realpath(dataDir), 'mergery-scratch');
                const path = join(root, payload.data.scratchKey!);
                await mkdir(root, { recursive: true, mode: 0o700 });

                if (!(await lstat(root)).isDirectory() || (await realpath(root)) !== root) {
                    return c.json({ error: 'Mergery Scratch must be a directory in app storage' }, 424);
                }

                await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
                    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                        throw error;
                    }
                });

                if (!(await lstat(path)).isDirectory() || (await realpath(path)) !== path) {
                    return c.json({ error: 'Mergery Scratch must be a directory in app storage' }, 424);
                }

                scratch = await workspaces.open(path);

                if (scratch.path !== path) {
                    return c.json({ error: 'Mergery Scratch directory changed' }, 424);
                }
            } catch {
                return c.json({ error: 'Could not open Mergery Scratch' }, 424);
            }
        }

        return new Response(
            runMergerySession(
                state,
                workspaces,
                payload.data.input,
                {
                    workspacePath: payload.data.workspacePath,
                    modeId: payload.data.modeId,
                    instructions: payload.data.instructions,
                    globalInstructions: payload.data.globalInstructions,
                    assignmentPrompt: payload.data.assignmentPrompt,
                    modelId,
                    routerId,
                    conversationKey: payload.data.conversationKey,
                },
                c.req.raw.signal,
                scratch,
                log,
            ),
            { headers: { 'Content-Type': 'application/x-ndjson' } },
        );
    };
}
