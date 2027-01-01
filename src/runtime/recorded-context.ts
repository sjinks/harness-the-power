import type { Mastra } from '@mastra/core/mastra';
import { SpanType } from '@mastra/core/observability';
import type { MastraCompositeStore } from '@mastra/core/storage';
import type { RecordedModelRequest } from '../shared/context-window.js';

/** Inspect previously recorded main-agent inference, without initiating a run or enabling tracing. */
export async function readLatestRecordedContext(
    mastra: Mastra,
    storage: MastraCompositeStore,
    { threadId, resourceId }: { threadId: string; resourceId: string },
): Promise<RecordedModelRequest | undefined> {
    await mastra.observability.flush();
    const store = await storage.getStore('observability');

    if (!store) {
        return undefined;
    }

    // Main-agent turns run sequentially within a thread. Inspect the newest
    // recorded turn first, not any nested subagent, observer or reflector runs.
    for (let page = 0; ; page += 1) {
        const result = await store.listTracesLight({
            filters: { threadId, resourceId, spanType: SpanType.AGENT_RUN },
            pagination: { page, perPage: 10 },
            orderBy: { field: 'startedAt', direction: 'DESC' },
        });

        for (const root of result.spans) {
            const trace = await store.getStructure({ traceId: root.traceId });
            const spans = trace?.spans ?? [];
            const byId = new Map(spans.map((span) => [span.spanId, span]));
            const candidates = spans
                .filter((span) => {
                    if (
                        span.spanType !== SpanType.MODEL_INFERENCE ||
                        span.threadId !== threadId ||
                        span.resourceId !== resourceId
                    ) {
                        return false;
                    }

                    const step = byId.get(span.parentSpanId ?? '');
                    const generation = byId.get(step?.parentSpanId ?? '');

                    return (
                        step?.spanType === SpanType.MODEL_STEP &&
                        generation?.spanType === SpanType.MODEL_GENERATION &&
                        generation.parentSpanId === root.spanId
                    );
                })
                .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());

            for (const candidate of candidates) {
                const recorded = await store.getSpan({ traceId: root.traceId, spanId: candidate.spanId });
                const span = recorded?.span;

                if (!span || !Array.isArray(span.input)) {
                    continue;
                }

                const { model, provider, tools } = span.attributes ?? {};
                let modelId;

                if (typeof model === 'string') {
                    if (typeof provider === 'string' && !model.startsWith(`${provider}/`)) {
                        modelId = `${provider}/${model}`;
                    } else {
                        modelId = model;
                    }
                } else {
                    modelId = undefined;
                }

                return {
                    capturedAt: candidate.startedAt.toISOString(),
                    messages: span.input,
                    ...(modelId === undefined ? {} : { modelId }),
                    ...(Array.isArray(tools) ? { tools } : {}),
                };
            }
        }

        if (!result.pagination?.hasMore) {
            return undefined;
        }
    }
}
