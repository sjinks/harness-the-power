import { createHmac, randomBytes } from 'node:crypto';
import type {
    PromptCacheDiagnostic,
    PromptFingerprint,
    SessionDiagnosticBundle,
} from '../shared/session-diagnostics.js';

function record(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function count(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function timestampMilliseconds(value: unknown): number {
    return value instanceof Date ? value.getTime() : Date.parse(String(value));
}

const MESSAGE_ROLES = new Set(['system', 'user', 'assistant', 'tool']);

/** Unknown entries, including serializer truncation markers, end the known message prefix. */
function recordedMessagePrefix(input: unknown[]): unknown[] {
    const end = input.findIndex((value) => {
        const message = record(value);

        return (
            typeof message.role !== 'string' || !MESSAGE_ROLES.has(message.role) || !Object.hasOwn(message, 'content')
        );
    });

    return end === -1 ? input : input.slice(0, end);
}

// Mastra renders state signals as XML-marked user messages in its normalized model input preview.
// These markers are candidates, not authenticated signal metadata (ordinary messages can contain them too).
const stateMarker =
    /^<(?:state|current-time|current-time-update|current-task-list|task-list-update|current-objective)(?:\s|>)/u;

/** Analyze existing opt-in trace previews, without changing prompts, provider options or tracing coverage. */
export function promptCacheDiagnostics(traces: SessionDiagnosticBundle['traces']): PromptCacheDiagnostic[] {
    // One key per export: equality is useful within this report, but hashes cannot be reused to guess prompt text.
    const key = randomBytes(32);
    const fingerprint = (value: unknown): PromptFingerprint | undefined => {
        if (value === undefined) {
            return undefined;
        }

        const text = JSON.stringify(value);

        return { bytes: Buffer.byteLength(text), fingerprint: createHmac('sha256', key).update(text).digest('hex') };
    };
    const inferences = traces.flatMap(({ traceId, spans }) =>
        spans
            .map(record)
            .filter((span) => span.spanType === 'model_inference')
            .map((span) => ({ traceId, span })),
    );

    inferences.sort((a, b) => timestampMilliseconds(a.span.startedAt) - timestampMilliseconds(b.span.startedAt));
    const previous = new Map<
        string,
        { row: PromptCacheDiagnostic; messages?: PromptFingerprint[]; recordedMessages?: unknown[] }
    >();

    return inferences.map(({ traceId, span }) => {
        const attributes = record(span.attributes);
        const usage = record(attributes.usage);
        const inputTokens = count(usage.inputTokens);
        const cachedInputTokens = count(record(usage.inputDetails).cacheRead) ?? count(usage.cachedInputTokens);
        const messages = Array.isArray(span.input) ? span.input : undefined;
        const recordedMessages = messages && recordedMessagePrefix(messages);
        const tools = Array.isArray(attributes.tools) ? attributes.tools : undefined;
        const toolSchemasComplete = tools?.every((tool) => {
            const { type, parameters, id } = record(tool);

            return type === 'provider-defined' || type === 'provider'
                ? typeof id === 'string'
                : !!parameters && typeof parameters === 'object';
        });
        const messageFingerprints = recordedMessages?.map((message) => fingerprint(message)!);
        const row: PromptCacheDiagnostic = {
            source: 'mastra-inference-preview',
            traceId,
            spanId: String(span.spanId),
            ...(typeof span.threadId === 'string' ? { threadId: span.threadId } : {}),
            startedAt: span.startedAt instanceof Date ? span.startedAt.toISOString() : String(span.startedAt),
            inputTokens,
            cachedInputTokens,
            cacheHitRatio:
                inputTokens !== undefined &&
                inputTokens > 0 &&
                cachedInputTokens !== undefined &&
                cachedInputTokens <= inputTokens
                    ? cachedInputTokens / inputTokens
                    : undefined,
            model: fingerprint(attributes.model === undefined ? undefined : [attributes.provider, attributes.model]),
            input: fingerprint(span.input ?? undefined),
            system: fingerprint(messages?.filter((message) => record(message).role === 'system')),
            tools: fingerprint(tools),
            toolSchemasComplete,
            stateSignalCandidates: fingerprint(
                messages?.filter((message) => {
                    const { role, content } = record(message);

                    return role === 'user' && typeof content === 'string' && stateMarker.test(content);
                }),
            ),
        };

        // Do not compare unrelated or unscoped threads. Nested agents normally have their own thread ID.
        if (typeof span.threadId === 'string' && typeof span.resourceId === 'string') {
            const scope = JSON.stringify([span.resourceId, span.threadId]);
            const prior = previous.get(scope);

            if (prior) {
                row.previous = { traceId: prior.row.traceId, spanId: prior.row.spanId };
                row.changes = Object.fromEntries(
                    (['model', 'input', 'system', 'tools', 'stateSignalCandidates'] as const).map((field) => {
                        if (
                            !row[field] ||
                            !prior.row[field] ||
                            (field === 'tools' && !(row.toolSchemasComplete && prior.row.toolSchemasComplete))
                        ) {
                            return [field, 'unknown'];
                        }

                        return [
                            field,
                            row[field].fingerprint === prior.row[field].fingerprint ? 'unchanged' : 'changed',
                        ];
                    }),
                );

                if (messageFingerprints && prior.messages) {
                    let common = 0;
                    let bytes = 0;

                    while (
                        common < Math.min(messageFingerprints.length, prior.messages.length) &&
                        messageFingerprints[common].fingerprint === prior.messages[common].fingerprint
                    ) {
                        bytes += messageFingerprints[common].bytes;
                        common++;
                    }

                    row.commonPrefix = { messages: common, messageBytes: bytes };

                    if (
                        common < Math.min(messageFingerprints.length, prior.messages.length) &&
                        recordedMessages &&
                        prior.recordedMessages
                    ) {
                        // Count the shared bytes within the first differing recorded message as well. This is
                        // particularly useful when an otherwise stable, long system message changes near its end.
                        const currentBytes = Buffer.from(JSON.stringify(recordedMessages[common]));
                        const previousBytes = Buffer.from(JSON.stringify(prior.recordedMessages[common] ?? null));
                        let commonBytes = 0;

                        while (
                            commonBytes < Math.min(currentBytes.length, previousBytes.length) &&
                            currentBytes[commonBytes] === previousBytes[commonBytes]
                        ) {
                            commonBytes++;
                        }

                        row.commonPrefix.firstDifferingMessagePrefixBytes = commonBytes;
                    }
                }
            }

            previous.set(scope, { row, messages: messageFingerprints, recordedMessages });
        }

        return row;
    });
}
