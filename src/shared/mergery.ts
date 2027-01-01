export const MERGERY_ORIGIN = 'https://the-mergery.go-vip.net';
export const MERGERY_SCRATCH_WORKSPACE = 'mergery:scratch';
export const MERGERY_INSTRUCTIONS_LIMIT = 12000;
export const MERGERY_INPUT_LIMIT = 200000;
export const MERGERY_REPLY_LIMIT = 4000;
export const DEFAULT_MERGERY_ASSIGNMENT_PROMPT =
    'Use the configured workspace and tools to answer the Mergery assignment. Write the reply for the requester. ' +
    'Leave internal approval, tool-delegation and publication status out of the reply.';
export const MERGERY_MODES = [
    { id: 'ask', label: 'Ask' },
    { id: 'build', label: 'Agent' },
    { id: 'plan', label: 'Plan' },
    { id: 'review', label: 'Review' },
] as const;

export type MergeryModeId = (typeof MERGERY_MODES)[number]['id'] | `agent:${string}`;

/** Built-ins or the canonical IDs generated for user-invocable custom agents. */
export function isMergeryModeId(value: unknown): value is MergeryModeId {
    if (typeof value !== 'string' || value.length > 1024) {
        return false;
    }

    const slug = value.slice('agent:'.length);

    return (
        MERGERY_MODES.some(({ id }) => id === value) ||
        (value.startsWith('agent:') && slug.length > 0 && !/[^a-z0-9_-]/u.test(slug))
    );
}

export interface MergeryPreferences {
    workspacePath: string;
    autoApprove: boolean;
    autoPublish: boolean;
    assignmentPrompt: string;
    instructions: string;
    modelId: string;
    routerId?: string;
    modeId: MergeryModeId;
}

export type MergeryAction =
    | { type: 'status' | 'retry-storage' }
    | { type: 'reset-storage'; text: string }
    | { type: 'review-audiences' }
    | { type: 'confirm-audiences'; token: string; ids: string[] }
    | { type: 'configure-global'; instructions: string }
    | { type: 'enable' | 'pause' | 'disconnect'; id: string }
    | { type: 'run' | 'publish' | 'skip'; id: string; requestId: string }
    | { type: 'prepare-reply'; id: string; requestId: string; text: string }
    | { type: 'configure'; id: string; preferences: MergeryPreferences }
    | { type: 'connect'; id?: string; key: string; space: string; username: string; password: string };

export interface MergeryJob {
    id: string;
    source: 'General' | 'Thread';
    text: string;
    stage: 'review' | 'working' | 'input' | 'sharing';
    sessionId?: string;
    draft?: string;
}

export type MergeryRunEvent =
    | { type: 'session'; id: string }
    | { type: 'working' | 'input' | 'heartbeat' }
    | { type: 'done'; text: string; reviewRequired?: boolean }
    | { type: 'error'; message?: string };

export interface MergeryStatus extends MergeryPreferences {
    job?: MergeryJob;
    id: string;
    state: 'paused' | 'listening' | 'working' | 'saving' | 'error';
    agent: string;
    space: string;
    readers: string[];
    detail?: string;
    enabled: boolean;
}

export interface MergerySettingsView {
    globalInstructions: string;
    pairings: MergeryStatus[];
    storageError?: string;
    audienceReview?: {
        token: string;
        changes: {
            id: string;
            agent: string;
            space: string;
            before: { id: string; name: string }[];
            after: { id: string; name: string }[];
        }[];
        unavailable: { id: string; agent: string; space: string; reason: string }[];
    };
}
