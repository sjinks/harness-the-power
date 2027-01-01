import { SpanType } from '@mastra/core/observability';
import type { Mastra } from '@mastra/core/mastra';
import type { MastraCompositeStore } from '@mastra/core/storage';
import type { ContextWindowSnapshot, ContextWindowUsage } from '../../shared/context-window.js';
import type { RecordedSystemMessage } from '../../shared/protocol.js';
import type { CompactionMemory } from '../compaction.js';
import type { SettingsStore } from '../settings.js';
import { type DiagnosticAttachmentRoot, exportSessionDiagnostics } from '../session-diagnostics.js';
import { readLatestRecordedContext } from '../recorded-context.js';
import { RouteError } from '../util.js';
import type { OpenWorkspace } from '../workspaces.js';

interface ContextReaderOptions {
    mastra: Mastra;
    storage: MastraCompositeStore;
    memory: Pick<CompactionMemory, 'contextWindow' | 'context'>;
    settings: Pick<SettingsStore, 'get'>;
    diagnosticAttachmentRoot: DiagnosticAttachmentRoot;
    isRunning: (workspace: OpenWorkspace, threadId: string) => Promise<boolean>;
}

/** Read models, context and diagnostics without recreating a live session. */
export class WorkspaceContextReader {
    readonly #options: ContextReaderOptions;

    public constructor(options: ContextReaderOptions) {
        this.#options = options;
    }

    /** System messages from the earliest recorded model call in this conversation. */
    public async recordedSystemPrompt(workspace: OpenWorkspace, threadId: string): Promise<RecordedSystemMessage[]> {
        const { resourceId } = workspace;
        const thread = await workspace.built.controller.queryThreadById({ threadId });

        if (thread?.resourceId !== resourceId) {
            throw new RouteError('Session not found', 404);
        }

        await this.#options.mastra.observability.flush();
        const store = await this.#options.storage.getStore('observability');

        if (!store) {
            return [];
        }

        for (let page = 0; ; page += 1) {
            const result = await store.listTracesLight({
                filters: { threadId, resourceId, spanType: SpanType.AGENT_RUN },
                pagination: { page, perPage: 10 },
                orderBy: { field: 'startedAt', direction: 'ASC' },
            });

            for (const { traceId } of result.spans) {
                const trace = await store.getStructure({ traceId });
                const first = trace?.spans
                    .filter(
                        (span) =>
                            span.spanType === SpanType.MODEL_INFERENCE &&
                            span.threadId === threadId &&
                            span.resourceId === resourceId,
                    )
                    .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime())[0];

                if (!first) {
                    continue;
                }

                const recorded = await store.getSpan({ traceId, spanId: first.spanId });
                const input = recorded?.span.input;

                return Array.isArray(input)
                    ? input.flatMap<RecordedSystemMessage>((message: unknown) => {
                          const item = message as { role?: unknown; content?: unknown } | null | undefined;

                          return item?.role === 'system' && typeof item.content === 'string'
                              ? [{ role: 'system', content: item.content, createdAt: first.startedAt.toISOString() }]
                              : [];
                      })
                    : [];
            }

            if (!result.pagination?.hasMore) {
                return [];
            }
        }
    }

    /** The selected model and stored context always belong to the requested workspace's thread. */
    static async #contextModel(workspace: OpenWorkspace, threadId: string): Promise<string | undefined> {
        const { controller } = workspace.built;
        const thread = await controller.queryThreadById({ threadId });

        if (thread?.resourceId !== workspace.resourceId) {
            throw new RouteError('Session not found', 404);
        }

        // Inspect saved selection without recreating live sessions or restoring disabled modes.
        const live = await controller.getSession(threadId);

        if (live?.thread.getId() === threadId && live.identity.getResourceId() === workspace.resourceId) {
            return live.model.get() || undefined;
        }

        const stored = thread.metadata?.currentModelId;

        return typeof stored === 'string' && stored ? stored : undefined;
    }

    public async contextWindow(workspace: OpenWorkspace, threadId: string): Promise<ContextWindowUsage> {
        const modelId = await WorkspaceContextReader.#contextModel(workspace, threadId);

        return this.#options.memory.contextWindow(threadId, workspace.resourceId, modelId);
    }

    public async sessionDiagnostics(workspace: OpenWorkspace, threadId: string, appVersion: string) {
        await WorkspaceContextReader.#contextModel(workspace, threadId);

        return exportSessionDiagnostics({
            mastra: this.#options.mastra,
            storage: this.#options.storage,
            appVersion,
            threadId,
            workspace: { path: workspace.path, resourceId: workspace.resourceId, controllerId: workspace.controllerId },
            tracingEnabled: this.#options.settings.get().conversationTracing === true,
            excludedAttachmentRoots: [this.#options.diagnosticAttachmentRoot],
            isRunning: () => this.#options.isRunning(workspace, threadId),
            retainedContext: async (id, resourceId) => {
                if (resourceId !== workspace.resourceId) {
                    throw new Error('Linked session retained context belongs to a different resource.');
                }

                const modelId = await WorkspaceContextReader.#contextModel(workspace, id);

                return this.#options.memory.context(id, resourceId, modelId);
            },
        });
    }

    public async contextSnapshot(workspace: OpenWorkspace, threadId: string): Promise<ContextWindowSnapshot> {
        const modelId = await WorkspaceContextReader.#contextModel(workspace, threadId);
        const snapshot = await this.#options.memory.context(threadId, workspace.resourceId, modelId);
        const lastModelRequest = await readLatestRecordedContext(this.#options.mastra, this.#options.storage, {
            threadId,
            resourceId: workspace.resourceId,
        }).catch(() => undefined);

        return { ...snapshot, lastModelRequest };
    }
}
