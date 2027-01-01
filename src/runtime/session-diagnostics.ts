import { type BigIntStats, constants } from 'node:fs';
import { type FileHandle, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Mastra } from '@mastra/core/mastra';
import { SpanType } from '@mastra/core/observability';
import type { MastraCompositeStore } from '@mastra/core/storage';
import { GOAL_STATE_TYPE, TASK_STATE_TYPE } from '@mastra/core/tools';
import type { ContextWindowSnapshot } from '../shared/context-window.js';
import type { DiagnosticAsset, SessionDiagnosticBundle } from '../shared/session-diagnostics.js';
import { GOAL_PROGRESS_TYPE } from './goal-progress.js';
import { promptCacheDiagnostics } from './prompt-cache-diagnostics.js';
import { responsesRequestDiagnostics } from './responses-request-diagnostics.js';
import { RuntimeStorage } from './storage.js';
import { RouteError, isInside } from './util.js';

function record(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function decodeBase64(value: string): Buffer {
    // Padding is optional, but when present it must complete a four-character group.
    const validAlphabet = /^[A-Za-z0-9+/]*={0,2}$/u.test(value);
    const validPadding = !value.endsWith('=') || value.length % 4 === 0;

    if (!validAlphabet || !validPadding) {
        throw new Error('Invalid base64 attachment');
    }

    const bytes = Buffer.from(value, 'base64');

    if (bytes.toString('base64').replace(/={1,2}$/u, '') !== value.replace(/={1,2}$/u, '')) {
        throw new Error('Invalid base64 attachment');
    }

    return bytes;
}

function decodePercentBytes(value: string): Buffer {
    if (/%(?![0-9a-f]{2})/iu.test(value)) {
        throw new Error('Invalid percent escape');
    }

    return Buffer.concat(
        value
            .split(/(%[0-9a-f]{2})/iu)
            .map((part) =>
                /^%[0-9a-f]{2}$/iu.test(part)
                    ? Buffer.from([Number.parseInt(part.slice(1), 16)])
                    : Buffer.from(part, 'utf8'),
            ),
    );
}

interface AttachmentProtection {
    roots: string[];
    protectedIds: Set<string>;
    handles: FileHandle[];
    directories: Map<FileHandle, BigIntStats>;
    available: boolean;
}

function fileIdentity(stats: BigIntStats): string {
    return `${stats.dev}:${stats.ino}`;
}

async function rejectProtectedEntry(handle: FileHandle, protectedIds: ReadonlySet<string>): Promise<void> {
    const stats = await handle.stat({ bigint: true });

    if (protectedIds.has(fileIdentity(stats))) {
        throw new Error('Attachment traverses a protected application entry');
    }
}

/** Return a pinned final descriptor without ever re-resolving an opened ancestor. */
async function openCanonicalPath(
    path: string,
    directory: boolean,
    protectedIds: ReadonlySet<string> = new Set(),
): Promise<FileHandle> {
    // Node does not expose openat/openat2. Linux procfs gives each subsequent open
    // a stable directory descriptor; do not fall back to a racy pathname read.
    if (process.platform !== 'linux') {
        throw new Error('Descriptor-anchored attachment reads are unavailable');
    }

    const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
    const handles = [await open('/', flags | constants.O_DIRECTORY)];

    try {
        await rejectProtectedEntry(handles[0], protectedIds);
        const components = path.split('/').filter(Boolean);

        for (const [index, component] of components.entries()) {
            const parent = handles[handles.length - 1];
            const directoryFlag = directory || index < components.length - 1 ? constants.O_DIRECTORY : 0;
            const handle = await open(`/proc/self/fd/${parent.fd}/${component}`, flags | directoryFlag);
            handles.push(handle);
            await rejectProtectedEntry(handle, protectedIds);
        }

        // Transfer ownership of the final handle to the caller; close every ancestor.
        return handles.pop()!;
    } finally {
        await Promise.all(handles.map((handle) => handle.close()));
    }
}

/** A runtime-owned descriptor retained from initialization, never reacquired during export. */
export interface DiagnosticAttachmentRoot {
    readonly path: string;
    readonly handle?: FileHandle;
}

export async function initializeDiagnosticAttachmentRoot(path: string): Promise<DiagnosticAttachmentRoot> {
    try {
        return { path, handle: await openCanonicalPath(await realpath(path), true) };
    } catch {
        // Export can still preserve history and inline assets if local reads are unavailable.
        return { path };
    }
}

async function pinProtectedEntry(
    handle: FileHandle,
    protection: AttachmentProtection,
    expectedIdentity?: string,
): Promise<void> {
    protection.handles.push(handle);
    const stats = await handle.stat({ bigint: true });
    const identity = fileIdentity(stats);

    if (expectedIdentity !== undefined && identity !== expectedIdentity) {
        throw new Error('Protected application root changed since runtime initialization');
    }

    if (protection.protectedIds.has(identity)) {
        return;
    }

    protection.protectedIds.add(identity);

    if (!stats.isDirectory()) {
        if (!stats.isFile()) {
            throw new Error('Unsupported protected application entry');
        }

        return;
    }

    // Pin every descendant, not just the root: a child can be renamed out while
    // its parent stays in place. Keep descriptors open to prevent inode reuse.
    protection.directories.set(handle, stats);
    const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;

    for (const name of await readdir(`/proc/self/fd/${handle.fd}`)) {
        const child = await open(`/proc/self/fd/${handle.fd}/${name}`, flags);
        await pinProtectedEntry(child, protection);
    }
}

async function verifyProtectedTree(protection: AttachmentProtection): Promise<void> {
    for (const [handle, before] of protection.directories) {
        const after = await handle.stat({ bigint: true });

        if (after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs) {
            protection.available = false;

            throw new Error('Protected application directories changed during capture');
        }
    }
}

async function pinAttachmentProtection(roots: readonly DiagnosticAttachmentRoot[]): Promise<AttachmentProtection> {
    const protection: AttachmentProtection = {
        roots: [],
        protectedIds: new Set(),
        handles: [],
        directories: new Map(),
        available: true,
    };

    try {
        for (const root of roots) {
            if (!root.handle) {
                throw new Error('Protected application root was not pinned at runtime initialization');
            }

            const expectedIdentity = fileIdentity(await root.handle.stat({ bigint: true }));
            const path = await realpath(root.path);
            const handle = await openCanonicalPath(path, true);
            protection.roots.push(path);
            await pinProtectedEntry(handle, protection, expectedIdentity);
        }

        // A mutation during enumeration may otherwise leave a new identity unpinned.
        await verifyProtectedTree(protection);
    } catch {
        // Incomplete or changing trees cannot safely classify local files.
        // Release partial pins immediately, including on descriptor exhaustion.
        protection.available = false;
        await Promise.all(protection.handles.splice(0).map((handle) => handle.close()));
        protection.directories.clear();
    }

    return protection;
}

async function readAttachment(file: string, protection: AttachmentProtection): Promise<Buffer> {
    await verifyProtectedTree(protection);
    const handle = await openCanonicalPath(file, false, protection.protectedIds);

    try {
        const stats = await handle.stat({ bigint: true });

        if (!stats.isFile() || stats.nlink !== 1n) {
            throw new Error('Attachment is not a singly linked regular file');
        }

        const bytes = await handle.readFile();
        // New descendants created and moved after pinning are unknown identities;
        // directory mutation must invalidate the bytes before they reach the bundle.
        await verifyProtectedTree(protection);

        return bytes;
    } finally {
        await handle.close();
    }
}

function attachmentMediaType(part: Record<string, unknown>): string | undefined {
    if (typeof part.mediaType === 'string') {
        return part.mediaType;
    }

    return typeof part.mimeType === 'string' ? part.mimeType : undefined;
}

async function attachmentAssets(
    threadId: string,
    messages: unknown[],
    protection: AttachmentProtection,
    workspacePath?: string,
): Promise<DiagnosticAsset[]> {
    const assets: DiagnosticAsset[] = [];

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
                mediaType: attachmentMediaType(part),
                status: 'missing',
            };

            try {
                let bytes: Buffer;

                if (source?.startsWith('data:')) {
                    const match = /^data:([^,]*),([\s\S]*)$/u.exec(source);

                    if (!match) {
                        throw new Error('Invalid data URI');
                    }

                    const base64 = /;[bB][aA][sS][eE]64$/u.test(match[1]);
                    const mediaType = match[1].replace(/;[bB][aA][sS][eE]64$/u, '');
                    asset.mediaType ??= mediaType || undefined;
                    const payload = decodePercentBytes(match[2]);

                    if (base64) {
                        const encoded = payload.toString('utf8').replace(/\s/gu, '');
                        bytes = decodeBase64(encoded);
                    } else {
                        bytes = payload;
                    }
                } else if (source && /^(?:https?:|blob:)/u.test(source.toLowerCase())) {
                    asset.status = 'external';
                    asset.reason = 'External URLs are not fetched during export.';
                    assets.push(asset);
                    continue;
                } else if (
                    source &&
                    workspacePath &&
                    (source.startsWith('file:') || isAbsolute(source) || source.startsWith('./'))
                ) {
                    if (!protection.available) {
                        throw new Error('Protected application directories could not be pinned');
                    }

                    const file = await realpath(
                        source.startsWith('file:') ? fileURLToPath(source) : resolve(workspacePath, source),
                    );

                    // WorkspaceManager.open() already canonicalized this boundary. Resolving it
                    // again would trust a replacement symlink and admit outside attachments.
                    if (!isInside(workspacePath, file) || protection.roots.some((root) => isInside(root, file))) {
                        throw new Error('Attachment outside workspace or inside application stores');
                    }

                    bytes = await readAttachment(file, protection);
                } else if (typeof part.data === 'string' && asset.mediaType) {
                    bytes = decodeBase64(part.data);
                } else {
                    throw new Error('Unavailable attachment reference');
                }

                asset.status = 'embedded';
                asset.encoding = 'base64';
                asset.data = bytes.toString('base64');
            } catch {
                asset.reason =
                    'Attachment bytes are unavailable, invalid, non-regular, multiply linked, outside the associated workspace, or inside protected application stores. The original reference is retained.';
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
    /** Caller-owned root descriptors must predate capture and remain open until it completes. */
    excludedAttachmentRoots?: readonly DiagnosticAttachmentRoot[];
    isRunning: () => Promise<boolean>;
    retainedContext: (threadId: string, resourceId: string) => Promise<ContextWindowSnapshot>;
}

/** Read native storage directly. Never export a rendered text projection or substitute retained memory for history. */
async function captureSessionDiagnostics(
    options: DiagnosticExportOptions,
    protection: AttachmentProtection,
): Promise<SessionDiagnosticBundle> {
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
        // A traced descendant can use another resource. Without a verified workspace
        // association, retain its local references rather than copying the root's files.
        const attachmentWorkspace = resourceId === workspace.resourceId ? workspace.path : undefined;
        bundle.assets.push(...(await attachmentAssets(thread.id, messages, protection, attachmentWorkspace)));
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
                () => {
                    if (storage instanceof RuntimeStorage) {
                        return storage.listDiagnosticBranches(thread.id, resourceId, page);
                    }

                    return observability.listBranches({
                        filters: { threadId: thread.id, resourceId },
                        pagination: { page, perPage: 100 },
                        orderBy: { field: 'startedAt', direction: 'ASC' },
                    });
                },
                thread.id,
            );

            if (!roots) {
                break;
            }

            for (const rootSpan of roots.branches) {
                if (traceSpans.get(rootSpan.traceId)?.has(rootSpan.spanId)) {
                    continue;
                }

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
                const branchSpans = new Map(trace.spans.map((span) => [span.spanId, span]));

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
                            span.threadId ?? thread.id,
                        );
                    }

                    if (
                        span.spanType === SpanType.MODEL_INFERENCE &&
                        (span.output === null || span.output === undefined)
                    ) {
                        warn(
                            'missing-model-output',
                            'A recorded model inference has no persisted response payload.',
                            span.threadId ?? thread.id,
                        );
                    }

                    if (span.spanType === SpanType.MODEL_INFERENCE && !Array.isArray(span.attributes?.tools)) {
                        warn(
                            'unavailable-tool-definitions',
                            'Historical tool definitions are not available on a recorded inference span; their absence may also mean no tools were offered.',
                            span.threadId ?? thread.id,
                        );
                    }

                    if (span.threadId && span.threadId !== thread.id && span.resourceId && !queued.has(span.threadId)) {
                        const child = await memory.getThreadById({
                            threadId: span.threadId,
                            resourceId: span.resourceId,
                        });

                        if (child?.resourceId === span.resourceId) {
                            let ancestorId = span.parentSpanId;
                            let parentThreadId: string | undefined;
                            const ancestry = new Set([span.spanId]);

                            while (ancestorId && !ancestry.has(ancestorId)) {
                                ancestry.add(ancestorId);
                                const ancestor = branchSpans.get(ancestorId);

                                if (!ancestor) {
                                    break;
                                }

                                if (ancestor.threadId && ancestor.threadId !== child.id) {
                                    parentThreadId = ancestor.threadId;
                                    break;
                                }

                                ancestorId = ancestor.parentSpanId;
                            }

                            queued.add(child.id);
                            pending.push({
                                thread: child,
                                parentThreadId,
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

    // Fork metadata is authoritative even when a trace queued the descendant first.
    for (const session of bundle.sessions) {
        const metadataParent = record(record(session.thread).metadata).parentThreadId;
        const parent = bundle.sessions.find((candidate) => candidate.threadId === metadataParent);

        if (
            session.threadId !== threadId &&
            parent &&
            parent.threadId !== session.threadId &&
            record(parent.thread).resourceId === record(session.thread).resourceId
        ) {
            session.parentThreadId = parent.threadId;
            session.relationship = 'fork';
        }
    }

    const traces = [...traceSpans].map(([traceId, spans]) => ({ traceId, spans: [...spans.values()] }));
    const promptCache =
        (await optional('Prompt-cache diagnostics', async () => promptCacheDiagnostics(traces))) ?? undefined;
    const responsesRequests =
        (await optional('Responses request diagnostics', async () => responsesRequestDiagnostics(traces))) ?? undefined;

    for (const asset of bundle.assets) {
        if (asset.status !== 'embedded') {
            warn(
                'unavailable-attachment',
                `Attachment ${asset.messageId}:${asset.partIndex} is ${asset.status}. See its original reference and reason.`,
                asset.threadId,
            );
        }
    }

    const runningAtEnd = await options.isRunning();

    if (bundle.runningAtStart || runningAtEnd) {
        warn(
            'running-turn',
            'A turn was running during export. In-flight messages, spans and results may not yet be persisted.',
        );
    }

    return {
        ...bundle,
        traces,
        promptCache,
        responsesRequests,
        runningAtEnd,
        captureFinishedAt: new Date().toISOString(),
    };
}

/** Hold protected identities across the entire family capture, including failures. */
export async function exportSessionDiagnostics(options: DiagnosticExportOptions): Promise<SessionDiagnosticBundle> {
    const protection = await pinAttachmentProtection(options.excludedAttachmentRoots ?? []);

    try {
        return await captureSessionDiagnostics(options, protection);
    } finally {
        await Promise.all(protection.handles.map((handle) => handle.close()));
    }
}
