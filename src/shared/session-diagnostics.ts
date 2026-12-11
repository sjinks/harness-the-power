/** Portable JSON diagnostic format. Raw storage records are deliberately not reduced to UI messages. */
export interface SessionDiagnosticIssue {
    code: string;
    message: string;
    threadId?: string;
}

export interface DiagnosticAsset {
    threadId: string;
    messageId: string;
    partIndex: number;
    source?: string;
    mediaType?: string;
    filename?: string;
    status: 'embedded' | 'external' | 'missing';
    encoding?: 'base64';
    data?: string;
    reason?: string;
}

export interface DiagnosticSession {
    threadId: string;
    parentThreadId?: string;
    relationship: 'root' | 'fork' | 'trace-descendant';
    thread: unknown;
    /** Complete persisted history in ascending createdAt order, not retained memory. */
    messages: unknown[];
    threadState: Record<string, unknown>;
    compaction: unknown;
    retainedContext: unknown;
}

export interface PromptFingerprint {
    /** Serialized bytes at the source named by the containing diagnostic, not provider tokens. */
    bytes: number;
    /** Keyed fingerprint; comparison lifetime and scope are defined by the containing diagnostic. */
    fingerprint: string;
}

export interface PromptCacheDiagnostic {
    source: 'mastra-inference-preview';
    traceId: string;
    spanId: string;
    threadId?: string;
    startedAt: string;
    inputTokens?: number;
    cachedInputTokens?: number;
    cacheHitRatio?: number;
    model?: PromptFingerprint;
    input?: PromptFingerprint;
    system?: PromptFingerprint;
    tools?: PromptFingerprint;
    /** False when a recorded tool lacks a function schema or provider tool identifier. */
    toolSchemasComplete?: boolean;
    stateSignalCandidates?: PromptFingerprint;
    previous?: { traceId: string; spanId: string };
    /** Equality describes only the normalized recorded preview, not the provider request. */
    changes?: Record<string, 'unchanged' | 'changed' | 'unknown'>;
    /** Matching recorded messages before any unknown entry; excludes truncation markers, array separators and provider serialization. */
    commonPrefix?: { messages: number; messageBytes: number; firstDifferingMessagePrefixBytes?: number };
}

/** Complete final request fingerprints, captured before dispatch; not proof of provider receipt or cache eligibility. */
export interface ResponsesRequestDiagnostic {
    source: 'openai-responses-wire';
    version: 1;
    /** Comparison lifetime ends at process restart. Fingerprints are scoped to resource/thread and credential. */
    epoch: string;
    sequence: number;
    request: PromptFingerprint;
    input: PromptFingerprint;
    instructions: PromptFingerprint;
    tools: PromptFingerprint;
    settings: PromptFingerprint;
    inputItems: number;
    previousSequence?: number;
    changes?: Record<string, 'changed' | 'unchanged'>;
    commonInputPrefix?: { items: number; bounded: boolean };
    appendOnly?: boolean;
}

export interface SessionDiagnosticBundle {
    format: 'htp-session-diagnostics';
    version: 1;
    appVersion: string;
    exportedAt: string;
    captureFinishedAt: string;
    rootThreadId: string;
    workspace: { path?: string; resourceId: string; controllerId: string };
    runningAtStart: boolean;
    runningAtEnd: boolean;
    tracingEnabledAtExport: boolean;
    sessions: DiagnosticSession[];
    /** Full recorded span payloads, including historical model inputs, separate from current retained context. */
    traces: { traceId: string; spans: unknown[] }[];
    /** Derived from recorded inference previews, without copying any prompt content. */
    promptCache?: PromptCacheDiagnostic[];
    /** Opt-in final transport observations, distinct from truncated inference previews. */
    responsesRequests?: {
        traceId: string;
        spanId: string;
        parentSpanId?: string;
        threadId?: string;
        startedAt: string;
        request: ResponsesRequestDiagnostic;
    }[];
    assets: DiagnosticAsset[];
    completeness: SessionDiagnosticIssue[];
}
