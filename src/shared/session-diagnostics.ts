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
    assets: DiagnosticAsset[];
    completeness: SessionDiagnosticIssue[];
}
