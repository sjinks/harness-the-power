import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { SpanType, resolveCurrentSpan } from '@mastra/core/observability';
import { z } from 'zod';
import type {
    PromptFingerprint,
    ResponsesRequestDiagnostic,
    SessionDiagnosticBundle,
} from '../shared/session-diagnostics.js';
import { stringifyJson } from './util.js';

export const RESPONSES_REQUEST_EVENT = 'htp.responses-request';
const MAX_SCOPES = 64;
const MAX_ITEMS = 2048;
const fingerprintSchema = z.object({
    bytes: z.number().int().nonnegative(),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
});
const requestSchema = z.object({
    source: z.literal('openai-responses-wire'),
    version: z.literal(1),
    epoch: z.uuid(),
    sequence: z.number().int().positive(),
    request: fingerprintSchema,
    input: fingerprintSchema,
    instructions: fingerprintSchema,
    tools: fingerprintSchema,
    settings: fingerprintSchema,
    inputItems: z.number().int().nonnegative(),
    previousSequence: z.number().int().positive().optional(),
    changes: z
        .partialRecord(
            z.enum(['request', 'input', 'instructions', 'tools', 'settings']),
            z.enum(['changed', 'unchanged']),
        )
        .optional(),
    commonInputPrefix: z.object({ items: z.number().int().nonnegative(), bounded: z.boolean() }).optional(),
    appendOnly: z.boolean().optional(),
});

/** Validate persisted events so a serializer marker cannot masquerade as complete wire evidence. */
export function responsesRequestDiagnostics(
    traces: SessionDiagnosticBundle['traces'],
): NonNullable<SessionDiagnosticBundle['responsesRequests']> {
    return traces.flatMap(({ traceId, spans }) =>
        spans.flatMap((value) => {
            if (!value || typeof value !== 'object') {
                return [];
            }

            const span = value as Record<string, unknown>;

            if (span.name !== RESPONSES_REQUEST_EVENT || typeof span.spanId !== 'string') {
                return [];
            }

            const parsed = requestSchema.safeParse(span.output);

            if (!parsed.success) {
                return [];
            }

            return [
                {
                    traceId,
                    spanId: span.spanId,
                    parentSpanId: typeof span.parentSpanId === 'string' ? span.parentSpanId : undefined,
                    threadId: typeof span.threadId === 'string' ? span.threadId : undefined,
                    startedAt: span.startedAt instanceof Date ? span.startedAt.toISOString() : String(span.startedAt),
                    request: parsed.data,
                },
            ];
        }),
    );
}

/** A recorder owns its secret key. Only hashes survive a request; no body or credential is retained. */
export class ResponsesRequestRecorder {
    readonly #key = randomBytes(32);
    readonly #epoch = randomUUID();
    #sequence = 0;
    readonly #previous = new Map<string, { row: ResponsesRequestDiagnostic; items: string[] }>();

    public capture(scope: string, body: string): ResponsesRequestDiagnostic | undefined {
        const payload: unknown = JSON.parse(body);

        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            return undefined;
        }

        const { input, instructions, tools, ...settings } = payload as Record<string, unknown>;

        if (!Array.isArray(input)) {
            return undefined;
        }

        const key = createHmac('sha256', this.#key).update(scope).digest();
        const hash = (text: string): PromptFingerprint => ({
            bytes: Buffer.byteLength(text),
            fingerprint: createHmac('sha256', key).update(text).digest('hex'),
        });
        const jsonHash = (value: unknown) => hash(stringifyJson(value) ?? '');
        const row: ResponsesRequestDiagnostic = {
            source: 'openai-responses-wire',
            version: 1,
            epoch: this.#epoch,
            sequence: ++this.#sequence,
            request: hash(body),
            input: jsonHash(input),
            instructions: jsonHash(instructions),
            tools: jsonHash(tools),
            settings: jsonHash(settings),
            inputItems: input.length,
        };
        const items = input.slice(0, MAX_ITEMS).map((item) => jsonHash(item).fingerprint);
        // Scope includes credential identity as well as resource/thread. Neither is exported.
        const scopeKey = createHmac('sha256', this.#key).update(scope).digest('hex');
        const previous = this.#previous.get(scopeKey);

        if (previous) {
            row.previousSequence = previous.row.sequence;
            row.changes = Object.fromEntries(
                (['request', 'input', 'instructions', 'tools', 'settings'] as const).map((field) => [
                    field,
                    row[field].fingerprint === previous.row[field].fingerprint ? 'unchanged' : 'changed',
                ]),
            );
            let matched = 0;

            while (
                matched < Math.min(items.length, previous.items.length) &&
                items[matched] === previous.items[matched]
            ) {
                matched += 1;
            }

            const bounded = matched === MAX_ITEMS && Math.min(input.length, previous.row.inputItems) > MAX_ITEMS;
            row.commonInputPrefix = { items: matched, bounded };
            row.appendOnly = bounded ? undefined : matched === previous.row.inputItems && input.length > matched;
        }

        this.#previous.delete(scopeKey);
        this.#previous.set(scopeKey, { row, items });

        if (this.#previous.size > MAX_SCOPES) {
            this.#previous.delete(this.#previous.keys().next().value!);
        }

        return row;
    }
}

interface CaptureContext {
    recorder: ResponsesRequestRecorder;
    scope: string;
    record: (row: ResponsesRequestDiagnostic) => void;
}
const captureContext = new AsyncLocalStorage<CaptureContext>();
const runtimeRecorder = new ResponsesRequestRecorder();

/** Explicit in-process capture for the comparison runner; never enables application tracing globally. */
export function withResponsesRequestCapture<T>(context: CaptureContext, fn: () => Promise<T>): Promise<T> {
    return captureContext.run(context, fn);
}

/** Called after all gateway transformations, immediately before fetch. Never touches the response stream. */
export function recordResponsesRequest(input: string | URL | Request, init?: RequestInit): void {
    try {
        let url;

        if (typeof input === 'string') {
            url = input;
        } else if (input instanceof URL) {
            url = input.href;
        } else {
            url = input.url;
        }

        if (url !== 'https://api.openai.com/v1/responses' || typeof init?.body !== 'string') {
            return;
        }

        const explicit = captureContext.getStore();
        const span = resolveCurrentSpan();
        const correlation = span?.isValid ? span.getCorrelationContext?.() : undefined;

        if (!explicit && (!correlation?.threadId || !correlation.resourceId)) {
            return;
        }

        const headers = new Headers(init.headers);
        const scope = JSON.stringify([
            explicit?.scope ?? [correlation?.resourceId, correlation?.threadId],
            headers.get('authorization'),
            headers.get('openai-organization'),
            headers.get('openai-project'),
        ]);
        const row = (explicit?.recorder ?? runtimeRecorder).capture(scope, init.body);

        if (!row) {
            return;
        }

        if (explicit) {
            explicit.record(row);
        } else {
            span?.createEventSpan({ type: SpanType.GENERIC, name: RESPONSES_REQUEST_EVENT, output: row });
        }
    } catch {
        // Optional diagnostics must not change inference, including when an exporter rejects an event.
    }
}
