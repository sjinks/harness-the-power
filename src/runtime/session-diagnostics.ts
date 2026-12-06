import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Mastra } from '@mastra/core/mastra';
import { SpanType } from '@mastra/core/observability';
import type { MastraCompositeStore } from '@mastra/core/storage';
import { GOAL_STATE_TYPE, TASK_STATE_TYPE } from '@mastra/core/tools';
import type { ContextWindowSnapshot } from '../shared/context-window.js';
import type { DiagnosticAsset, SessionDiagnosticBundle } from '../shared/session-diagnostics.js';
import { GOAL_PROGRESS_TYPE } from './goal-progress.js';
import { RouteError, isInside } from './util.js';

function record(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function attachmentAssets(
    threadId: string,
    messages: unknown[],
    workspacePath?: string,
    excludedRoots: string[] = [],
): DiagnosticAsset[] {
    const assets: DiagnosticAsset[] = [];
    const protectedRoots = excludedRoots.map((root) => {
        try {
            return realpathSync(root);
        } catch {
            return resolve(root);
        }
    });
    for (const value of messages) {
        const message = record(value);
        const parts = record(message.content).parts;
        if (!Array.isArray(parts)) {
            continue;
        }
        for (const [partIndex, value] of parts.entries()) {
            const part = record(value);
            if (part.type !== 'file' && part.type !== 'image') {
                continue;
            }
            const reference = part.url ?? part.data ?? part.image;
            const source = typeof reference === 'string' ? reference : undefined;
            const asset: DiagnosticAsset = {
                threadId,
                messageId: String(message.id),
                partIndex,
                source,
                filename: typeof part.filename === 'string' ? part.filename : undefined,
                mediaType:
                    typeof part.mediaType === 'string'
                        ? part.mediaType
                        : typeof part.mimeType === 'string'
                          ? part.mimeType
                          : undefined,
                status: 'missing',
            };
            try {
                let bytes: Buffer;
                if (source?.startsWith('data:')) {
                    const match = /^data:([^;,]*)(;base64)?,([\s\S]*)$/.exec(source);
                    if (!match) {
                        throw new Error('Invalid data URI');
                    }
                    asset.mediaType ??= match[1] || undefined;
                    if (match[2]) {
                        const encoded = match[3].replace(/\s/g, '');
                        bytes = Buffer.from(encoded, 'base64');
                        if (bytes.toString('base64').replace(/={1,2}$/, '') !== encoded.replace(/={1,2}$/, '')) {
                            throw new Error('Invalid base64 attachment');
                        }
                    } else {
                        bytes = Buffer.from(decodeURIComponent(match[3]), 'utf8');
                    }
                } else if (source && /^(?:https?:|blob:)/i.test(source)) {
                    asset.status = 'external';
                    asset.reason = 'External URLs are not fetched during export.';
                    assets.push(asset);
                    continue;
                } else if (
                    source &&
                    workspacePath &&
                    (source.startsWith('file:') || isAbsolute(source) || source.startsWith('./'))
                ) {
                    const file = realpathSync(
                        source.startsWith('file:') ? fileURLToPath(source) : resolve(workspacePath, source),
                    );
                    if (
                        !isInside(realpathSync(workspacePath), file) ||
                        protectedRoots.some((root) => isInside(root, file))
                    ) {
                        throw new Error('Attachment outside workspace or inside application stores');
                    }
                    bytes = readFileSync(file);
                } else if (
                    typeof part.data === 'string' &&
                    asset.mediaType &&
                    /^[A-Za-z0-9+/]*={0,2}$/.test(part.data)
                ) {
                    bytes = Buffer.from(part.data, 'base64');
                    if (bytes.toString('base64').replace(/={1,2}$/, '') !== part.data.replace(/={1,2}$/, '')) {
                        throw new Error('Invalid base64 attachment');
                    }
                } else {
                    throw new Error('Unavailable attachment reference');
                }
                asset.status = 'embedded';
                asset.encoding = 'base64';
                asset.data = bytes.toString('base64');
            } catch {
                asset.reason =
                    'Attachment bytes are unavailable, invalid, outside the associated workspace, or inside protected application stores. The original reference is retained.';
            }
            assets.push(asset);
        }
    }
    return assets;
}

export interface DiagnosticExportOptions {
    mastra: Mastra;
    storage: MastraCompositeStore;
    appVersion: string;
    threadId: string;
    workspace: SessionDiagnosticBundle['workspace'];
    tracingEnabled: boolean;
    excludedAttachmentRoots?: string[];
    isRunning: () => Promise<boolean>;
    retainedContext: (threadId: string, resourceId: string) => Promise<ContextWindowSnapshot>;
}

/** Read native storage directly. Never export a rendered text projection or substitute retained memory for history. */
export async function exportSessionDiagnostics(options: DiagnosticExportOptions): Promise<SessionDiagnosticBundle> {
    const { storage, mastra, threadId, workspace } = options;
    const memory = await storage.getStore('memory');
    const root = await memory?.getThreadById({ threadId, resourceId: workspace.resourceId });
    if (!memory || root?.resourceId !== workspace.resourceId) {
        throw new RouteError('Session not found', 404);
    }
    const bundle: SessionDiagnosticBundle = {
        format: 'htp-session-diagnostics',
        version: 1,
        appVersion: options.appVersion,
        exportedAt: new Date().toISOString(),
        captureFinishedAt: '',
        rootThreadId: threadId,
        workspace,
        runningAtStart: await options.isRunning(),
        runningAtEnd: false,
        tracingEnabledAtExport: options.tracingEnabled,
        sessions: [],
        traces: [],
        assets: [],
        completeness: [
            {
                code: 'non-atomic-capture',
                message:
                    'Storage is read without stopping execution. Records may change during capture; no atomic snapshot is claimed.',
            },
            {
                code: 'unrecorded-events',
                message: 'Transient UI/stream events and data never persisted cannot be recovered.',
            },
            {
                code: 'historical-trace-coverage',
                message:
                    'Historical tracing coverage cannot be proven. Missing historical model inputs, responses or tool definitions cannot be reconstructed from current context.',
            },
            {
                code: 'attachment-scope',
                message:
                    'File/image content parts are inspected for attachment bytes. External URLs are not fetched and paths outside the associated workspace are not read. Arbitrary references in tool output are not dereferenced.',
            },
        ],
    };
    const warn = (code: string, message: string, id?: string): void => {
        bundle.completeness.push({ code, message, threadId: id });
    };
    async function optional<T>(label: string, action: () => Promise<T>, id?: string): Promise<T | null> {
        try {
            return await action();
        } catch {
            warn('unavailable-section', `${label} could not be read; this section is incomplete.`, id);
            return null;
        }
    }
    await optional('Pending trace flush', () => mastra.observability.flush());
    const observability = await storage.getStore('observability');
    const state = await storage.getStore('threadState');
    if (!options.tracingEnabled) {
        warn(
            'tracing-disabled',
            'Tracing is disabled at export time. Only previously recorded traces can be included.',
        );
    }
    const pending = [
        { thread: root, relationship: 'root' as const, parentThreadId: undefined as string | undefined } as {
            thread: typeof root;
            relationship: 'root' | 'fork' | 'trace-descendant';
            parentThreadId?: string;
        },
    ];
    const visited = new Set<string>();
    const queued = new Set([threadId]);
    const traceSpans = new Map<string, Map<string, unknown>>();
    const recordedThreads = new Set<string>();
    while (pending.length) {
        const next = pending.shift()!;
        const thread = next.thread;
        if (visited.has(thread.id)) {
            continue;
        }
        visited.add(thread.id);
        const resourceId = thread.resourceId;
        const history = await memory.listMessages({
            threadId: thread.id,
            resourceId,
            perPage: false,
            orderBy: { field: 'createdAt', direction: 'ASC' },
        });
        const messages = history.messages.filter(
            (message) => message.threadId === thread.id && (!message.resourceId || message.resourceId === resourceId),
        );
        const threadState: Record<string, unknown> = {};
        for (const type of [TASK_STATE_TYPE, GOAL_STATE_TYPE, GOAL_PROGRESS_TYPE]) {
            threadState[type] = state
                ? await optional(`Thread state ${type}`, () => state.getState({ threadId: thread.id, type }), thread.id)
                : null;
        }
        if (!state) {
            warn('thread-state-unavailable', 'The thread-state storage domain is unavailable.', thread.id);
        }
        const context = await optional(
            'Retained context',
            () => options.retainedContext(thread.id, resourceId),
            thread.id,
        );
        // This diagnostic is scoped to one conversation family, not unrelated resource-level chats.
        if (context?.otherThreadsContext) {
            warn(
                'cross-thread-context-omitted',
                'Cross-thread retained context was excluded to avoid unrelated sessions.',
                thread.id,
            );
        }
        const retainedContext = context ? { ...context, otherThreadsContext: undefined } : null;
        bundle.sessions.push({
            threadId: thread.id,
            parentThreadId: next.parentThreadId,
            relationship: next.relationship,
            thread,
            messages,
            threadState,
            retainedContext,
            compaction: await optional(
                'Compaction state',
                () => memory.getObservationalMemory(thread.id, resourceId),
                thread.id,
            ),
        });
        bundle.assets.push(...attachmentAssets(thread.id, messages, workspace.path, options.excludedAttachmentRoots));
        const children = await optional(
            'Linked forked sessions',
            () =>
                memory.listThreads({ perPage: false, filter: { resourceId, metadata: { parentThreadId: thread.id } } }),
            thread.id,
        );
        for (const child of children?.threads ?? []) {
            if (
                child.resourceId === resourceId &&
                child.metadata?.parentThreadId === thread.id &&
                !queued.has(child.id)
            ) {
                queued.add(child.id);
                pending.push({ thread: child, parentThreadId: thread.id, relationship: 'fork' });
            }
        }
        if (!observability) {
            warn('traces-unavailable', 'The observability storage domain is unavailable.', thread.id);
            continue;
        }
        let found = recordedThreads.has(thread.id);
        for (let page = 0; ; page += 1) {
            const roots = await optional(
                'Trace index',
                () =>
                    observability.listTracesLight({
                        filters: { threadId: thread.id, resourceId },
                        pagination: { page, perPage: 100 },
                        orderBy: { field: 'startedAt', direction: 'ASC' },
                    }),
                thread.id,
            );
            if (!roots) {
                break;
            }
            for (const rootSpan of roots.spans) {
                const trace = await optional(
                    'Recorded trace',
                    () => observability.getBranch({ traceId: rootSpan.traceId, spanId: rootSpan.spanId }),
                    thread.id,
                );
                if (!trace) {
                    warn('missing-trace', 'An indexed trace has no available span payloads.', thread.id);
                    continue;
                }
                const spans = traceSpans.get(rootSpan.traceId) ?? new Map<string, unknown>();
                traceSpans.set(rootSpan.traceId, spans);
                for (const span of trace.spans) {
                    spans.set(span.spanId, span);
                    if (span.threadId) {
                        recordedThreads.add(span.threadId);
                    }
                    found = true;
                    if (!span.endedAt) {
                        warn(
                            'unfinished-span',
                            'A recorded span has not ended. Its response, timing and usage may be incomplete.',
                            span.threadId ?? thread.id,
                        );
                    }
                    if (
                        span.spanType === SpanType.MODEL_INFERENCE &&
                        (span.input === null || span.input === undefined)
                    ) {
                        warn(
                            'missing-model-input',
                            'A recorded model inference has no historical input payload.',
                            thread.id,
                        );
                    }
                    if (
                        span.spanType === SpanType.MODEL_INFERENCE &&
                        (span.output === null || span.output === undefined)
                    ) {
                        warn(
                            'missing-model-output',
                            'A recorded model inference has no persisted response payload.',
                            thread.id,
                        );
                    }
                    if (span.spanType === SpanType.MODEL_INFERENCE && !Array.isArray(span.attributes?.tools)) {
                        warn(
                            'unavailable-tool-definitions',
                            'Historical tool definitions are not available on a recorded inference span; their absence may also mean no tools were offered.',
                            thread.id,
                        );
                    }
                    if (span.threadId && span.threadId !== thread.id && span.resourceId && !queued.has(span.threadId)) {
                        const child = await memory.getThreadById({
                            threadId: span.threadId,
                            resourceId: span.resourceId,
                        });
                        if (child?.resourceId === span.resourceId) {
                            queued.add(child.id);
                            pending.push({
                                thread: child,
                                parentThreadId: thread.id,
                                relationship: 'trace-descendant',
                            });
                        }
                    }
                }
            }
            if (!roots.pagination?.hasMore) {
                break;
            }
        }
        if (!found) {
            warn('no-recorded-traces', 'No recorded trace payloads were found for this session.', thread.id);
        }
    }
    bundle.traces = [...traceSpans].map(([traceId, spans]) => ({ traceId, spans: [...spans.values()] }));
    for (const asset of bundle.assets) {
        if (asset.status !== 'embedded') {
            warn(
                'unavailable-attachment',
                `Attachment ${asset.messageId}:${asset.partIndex} is ${asset.status}. See its original reference and reason.`,
                asset.threadId,
            );
        }
    }
    bundle.runningAtEnd = await options.isRunning();
    if (bundle.runningAtStart || bundle.runningAtEnd) {
        warn(
            'running-turn',
            'A turn was running during export. In-flight messages, spans and results may not yet be persisted.',
        );
    }
    bundle.captureFinishedAt = new Date().toISOString();
    return bundle;
}
