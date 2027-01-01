import { createOpenAI } from '@ai-sdk/openai';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { ChatGptGateway } from '../dist/runtime/gateways/chatgpt.js';
import { fetchWithDaybreak } from '../dist/runtime/daybreak.js';
import {
    recordResponsesRequest,
    ResponsesRequestRecorder,
    withResponsesRequestCapture,
} from '../dist/runtime/responses-request-diagnostics.js';

const { Response } = globalThis;

const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : undefined);
const diagnosticTypes = new Set(['cache_hit', 'cache_miss', 'comparison_response_not_found', 'unavailable']);
const diagnosticReasons = new Set([
    'model_changed',
    'prompt_cache_key_changed',
    'service_tier_changed',
    'tools_changed',
    'text_format_changed',
    'reasoning_effort_changed',
    'verbosity_changed',
    'context_compacted',
    'input_changed',
]);

/** Synthetic output for offline serialization tests. These tokens are fixtures, not measurements. */
export function offlineResponse(index, diagnostic) {
    const created = {
        type: 'response.created',
        response: { id: `resp_fixture_${index}`, created_at: 0, model: 'offline-fixture' },
    };

    return new Response(
        `data: ${JSON.stringify(created)}\n\ndata: ${JSON.stringify({
            type: 'response.completed',
            response: {
                id: `resp_fixture_${index}`,
                created_at: 0,
                status: 'completed',
                ...(diagnostic ? { prompt_cache_diagnostics: diagnostic } : {}),
                usage: {
                    input_tokens: 2048,
                    output_tokens: 2,
                    input_tokens_details: { cached_tokens: index === 0 ? 0 : 1024, cache_write_tokens: 256 },
                },
            },
        })}\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } },
    );
}

/** No retries. One in-flight request may overshoot the reported input+output stopping threshold. */
export async function runPromptCacheComparison({ model, tokenBudget, requests = 4, providerComparison = false }) {
    if (
        !Number.isSafeInteger(tokenBudget) ||
        tokenBudget <= 0 ||
        !Number.isSafeInteger(requests) ||
        requests < 2 ||
        requests > 20
    ) {
        throw new Error('Require a positive integer token budget and 2–20 requests.');
    }

    const report = {
        format: 'htp-prompt-cache-comparison',
        version: 1,
        tokenBudget,
        requests,
        providerComparison,
        reportedTokens: 0,
        usageComplete: true,
        stop: 'request-limit',
        trials: [],
    };
    const recorder = new ResponsesRequestRecorder();
    // Unique lines make a meaningful cache-sized synthetic prefix; no private session content is replayed.
    const policy = Array.from(
        { length: 160 },
        (_, i) => `Rule ${i}: preserve evidence and return the requested short answer.`,
    ).join('\n');
    const base = [
        { role: 'system', content: policy },
        { role: 'user', content: [{ type: 'text', text: 'Reply with exactly OK.' }] },
    ];
    let previousResponseId;

    for (let index = 0; index < requests; index += 1) {
        const trial = { index, wire: [] };
        report.trials.push(trial);
        // Keep identical calls adjacent, then append once, then repeat the appended input: A, A, B, B.
        const appended = index % 4 >= 2;
        trial.control = 'identical';

        if (index % 4 === 0) {
            trial.control = 'baseline';
        } else if (index % 4 === 2) {
            trial.control = 'append-only';
        }

        const prompt = appended
            ? [...base, { role: 'user', content: [{ type: 'text', text: 'Still reply with exactly OK.' }] }]
            : base;

        try {
            await withResponsesRequestCapture(
                { recorder, scope: 'comparison', record: (row) => trial.wire.push(row) },
                async () => {
                    const { stream } = await model.doStream({
                        prompt,
                        maxOutputTokens: 64,
                        abortSignal: AbortSignal.timeout(60_000),
                        providerOptions: {
                            openai: {
                                store: false,
                                ...(providerComparison && previousResponseId
                                    ? { promptCacheOptions: { comparisonResponseId: previousResponseId } }
                                    : {}),
                            },
                        },
                    });
                    const reader = stream.getReader();
                    let finish;
                    let responseId;

                    try {
                        for (;;) {
                            const { value, done } = await reader.read();
                            if (done) break;
                            if (value.type === 'error') throw new Error('Provider stream error');
                            if (value.type === 'response-metadata') responseId = value.id;
                            if (value.type === 'finish') finish = value;
                        }
                    } finally {
                        await reader.cancel().catch(() => undefined);
                        reader.releaseLock();
                    }

                    const usage = finish?.usage;
                    const input = count(usage?.inputTokens?.total);
                    const output = count(usage?.outputTokens?.total);
                    const finishReason = finish?.finishReason?.unified;
                    trial.usage = {
                        inputTokens: input,
                        outputTokens: output,
                        // The SDK normalizes an absent cache-read field to zero. Preserve provider uncertainty.
                        cachedInputTokens: count(usage?.raw?.input_tokens_details?.cached_tokens),
                        cacheWriteTokens: count(usage?.inputTokens?.cacheWrite),
                    };
                    // Do not export arbitrary provider metadata (it may contain prompt or reasoning content).
                    const metadata = finish?.providerMetadata?.openai;
                    const candidateId = metadata?.responseId ?? responseId;
                    previousResponseId =
                        typeof candidateId === 'string' && /^resp_[a-zA-Z0-9_-]{1,256}$/u.test(candidateId)
                            ? candidateId
                            : undefined;
                    trial.responseId = previousResponseId;
                    const diagnostic = metadata?.promptCacheDiagnostics;

                    if (diagnostic) {
                        trial.providerDiagnostic = {
                            type: diagnosticTypes.has(diagnostic.type) ? diagnostic.type : 'other',
                            reason: diagnosticReasons.has(diagnostic.reason) ? diagnostic.reason : undefined,
                            comparisonReusableTokens: count(diagnostic.comparison_reusable_tokens),
                            cacheMissedTokens: count(diagnostic.cache_missed_tokens),
                        };
                    }

                    if (input === undefined || output === undefined) {
                        report.usageComplete = false;
                        report.stop = 'unknown-usage';
                    } else {
                        report.reportedTokens += input + output;
                    }

                    if (providerComparison && finishReason && finishReason !== 'stop') {
                        report.stop = 'incomplete-response';
                    }
                },
            );
        } catch (error) {
            trial.failure = {
                kind: error?.name === 'TimeoutError' ? 'timeout' : 'provider-error',
                httpStatus:
                    Number.isInteger(error?.statusCode) && error.statusCode >= 100 && error.statusCode <= 599
                        ? error.statusCode
                        : undefined,
            };
            report.usageComplete = false;
            report.stop = 'provider-error';
        }

        if (report.stop !== 'request-limit') break;

        if (report.reportedTokens >= tokenBudget) {
            report.stop = 'token-budget';
            break;
        }

        if (providerComparison && !previousResponseId) {
            report.stop = 'missing-response-id';
            break;
        }
    }

    return report;
}

export async function main(args = process.argv.slice(2)) {
    const { values } = parseArgs({
        args,
        options: {
            live: { type: 'boolean', default: false },
            provider: { type: 'string', default: 'openai' },
            model: { type: 'string' },
            'token-budget': { type: 'string' },
            requests: { type: 'string', default: '4' },
            'provider-comparison': { type: 'boolean', default: false },
        },
    });

    if (!['openai', 'chatgpt'].includes(values.provider)) throw new Error('Provider must be openai or chatgpt.');
    if (values.live && (!values.model || !values['token-budget']))
        throw new Error('Live mode requires --model and --token-budget.');
    const tokenBudget = Number(values['token-budget'] ?? 10_000);
    const requests = Number(values.requests);

    if (
        !Number.isSafeInteger(tokenBudget) ||
        tokenBudget <= 0 ||
        !Number.isSafeInteger(requests) ||
        requests < 2 ||
        requests > 20
    ) {
        throw new Error('Require a positive integer token budget and 2–20 requests.');
    }

    let model;

    if (!values.live) {
        let index = 0;
        model = createOpenAI({
            apiKey: 'offline-fixture',
            fetch: async (url, init) => {
                recordResponsesRequest(url, init);

                return offlineResponse(index++);
            },
        }).responses(values.model ?? 'offline-fixture');
    } else if (values.provider === 'chatgpt') {
        const accessToken = process.env.HTP_CHATGPT_ACCESS_TOKEN;
        const accountId = process.env.HTP_CHATGPT_ACCOUNT_ID;
        if (!accessToken || !accountId)
            throw new Error(
                'ChatGPT live mode requires an explicitly supplied access token and account ID in the environment.',
            );
        model = new ChatGptGateway(async () => ({ accessToken, accountId })).resolveLanguageModel({
            apiKey: accountId,
            modelId: values.model,
        });
    } else {
        if (!process.env.OPENAI_API_KEY) throw new Error('Live OpenAI mode requires OPENAI_API_KEY.');
        model = createOpenAI({
            apiKey: process.env.OPENAI_API_KEY,
            baseURL: 'https://api.openai.com/v1',
            fetch: fetchWithDaybreak,
        }).responses(values.model);
    }

    const report = await runPromptCacheComparison({
        model,
        tokenBudget,
        requests,
        providerComparison: values['provider-comparison'],
    });

    return {
        ...report,
        mode: values.live ? 'live' : 'offline-synthetic',
        provider: values.provider,
        model: values.model ?? 'offline-fixture',
    };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const report = await main();
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        if (['provider-error', 'unknown-usage', 'missing-response-id', 'incomplete-response'].includes(report.stop))
            process.exitCode = 1;
    } catch {
        // SDK errors may embed a raw request or response; keep CLI failures credential-safe.
        process.stderr.write(
            'Comparison could not start. Check arguments and credential environment; see docs/prompt-cache-diagnostics.md.\n',
        );
        process.exitCode = 1;
    }
}
