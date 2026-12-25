/** Estimated tokens in the retained memory, not the complete provider prompt. */
export interface ContextWindowUsage {
    modelId: string | null;
    contextWindowTokens: number;
    /** Effective retained conversation budget; null without automatic compaction. */
    workingContextTokens: number | null;
    limitSource: 'catalog' | 'ollama' | 'fallback' | 'override';
    estimatedTokens: number;
    messageTokens: number;
    observationTokens: number;
    compactionThresholdTokens: number | null;
    compactionStrategy?: import('./compaction.js').CompactionStrategy | null;
    hasObservations: boolean;
    updatedAt: string;
}

export interface ContextMessage {
    id: string;
    role: string;
    content: unknown;
}

/** Native stored memory context, excluding agent instructions, tool schemas and run-time processors. */
export interface ContextWindowSnapshot {
    usage: ContextWindowUsage;
    scope: 'memory';
    capturedAt: string;
    limitations: string[];
    systemMessage?: string;
    messages: ContextMessage[];
    continuationMessage?: ContextMessage;
    otherThreadsContext?: string;
    lastModelRequest?: RecordedModelRequest;
}

/** A previously recorded model call, when tracing was already enabled. */
export interface RecordedModelRequest {
    capturedAt: string;
    messages: unknown[];
    modelId?: string;
    tools?: unknown[];
}
