import assert from 'node:assert/strict';
import test from 'node:test';
import { Observability } from '@mastra/observability';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { createOpenAI } from '@ai-sdk/openai';
import { executeWithContext, SpanType } from '@mastra/core/observability';
import { initContextStorage } from '@mastra/core/observability/context-storage';
import { ChatGptGateway } from '../dist/runtime/gateways/chatgpt.js';
import { fetchWithDaybreak } from '../dist/runtime/daybreak.js';
import {
    recordResponsesRequest,
    ResponsesRequestRecorder,
    withResponsesRequestCapture,
    responsesRequestDiagnostics,
} from '../dist/runtime/responses-request-diagnostics.js';
import { offlineResponse, main, runPromptCacheComparison } from '../scripts/prompt-cache-compare.mjs';

const { Headers, ReadableStream, Response } = globalThis;

const url = 'https://api.openai.com/v1/responses';
const body = (input = [{ role: 'user', content: 'Private fixture' }], rest = {}) =>
    JSON.stringify({ model: 'fixture', input, stream: true, ...rest });

test('wire fingerprints classify identical, appended and edited input beyond preview truncation', () => {
    const recorder = new ResponsesRequestRecorder();
    const input = Array.from({ length: 80 }, (_, i) => ({ role: 'user', content: `Private ${i}` }));
    const first = recorder.capture('scope', body(input));
    const same = recorder.capture('scope', body(input));
    assert.equal(same.request.bytes, Buffer.byteLength(body(input)));
    assert.equal(same.changes.request, 'unchanged');
    assert.deepEqual(same.commonInputPrefix, { items: 80, bounded: false });
    const added = recorder.capture('scope', body([...input, { role: 'user', content: 'new' }]));
    assert.equal(added.appendOnly, true);
    assert.equal(added.previousSequence, same.sequence);
    input[60] = { role: 'user', content: 'changed' };
    const edited = recorder.capture('scope', body(input));
    assert.deepEqual(edited.commonInputPrefix, { items: 60, bounded: false });
    assert.equal(edited.appendOnly, false);
    assert.notEqual(first.input.fingerprint, edited.input.fingerprint);
    assert.doesNotMatch(JSON.stringify([first, same, added, edited]), /Private/u);
});

test('tool ordering, instructions, settings and scope changes remain distinguishable', () => {
    const recorder = new ResponsesRequestRecorder();
    const tools = [{ name: 'a', description: 'Private schema' }, { name: 'b' }];
    const first = recorder.capture(
        'thread-a',
        body([], { tools, instructions: 'Private instruction', reasoning: { effort: 'low' } }),
    );
    const reordered = recorder.capture(
        'thread-a',
        body([], { tools: [...tools].reverse(), instructions: 'Private instruction', reasoning: { effort: 'low' } }),
    );

    assert.equal(reordered.changes.tools, 'changed');
    assert.equal(reordered.changes.settings, 'unchanged');
    const changed = recorder.capture(
        'thread-a',
        body([], { tools: [...tools].reverse(), instructions: 'different', reasoning: { effort: 'high' } }),
    );

    assert.equal(changed.changes.instructions, 'changed');
    assert.equal(changed.changes.settings, 'changed');
    const other = recorder.capture('thread-b', body([], { tools }));
    assert.equal(other.previousSequence, undefined);
    assert.notEqual(other.input.fingerprint, first.input.fingerprint);
    const restarted = new ResponsesRequestRecorder().capture('thread-a', body([], { tools }));
    assert.notEqual(first.epoch, restarted.epoch);
    assert.notEqual(first.tools.fingerprint, restarted.tools.fingerprint);
    recorder.capture('null-vs-absent', body([]));
    const explicitNull = recorder.capture('null-vs-absent', body([], { instructions: null }));
    assert.equal(explicitNull.changes.instructions, 'changed');
});

test('bounded prefix storage reports unknown append behavior instead of overstating long matches', () => {
    const recorder = new ResponsesRequestRecorder();

    for (const length of [2047, 2048, 2049]) {
        const input = Array.from({ length }, () => ({ role: 'user', content: 'x' }));
        recorder.capture(`scope-${length}`, body(input));
        const row = recorder.capture(`scope-${length}`, body([...input, { role: 'user', content: 'y' }]));
        assert.deepEqual(row.commonInputPrefix, { items: Math.min(length, 2048), bounded: length > 2048 });
        assert.equal(row.appendOnly, length > 2048 ? undefined : true);
    }

    recorder.capture('evict', body());
    for (let i = 0; i < 64; i += 1) recorder.capture(`other-${i}`, body());
    assert.equal(recorder.capture('evict', body()).previousSequence, undefined);
});

test('ChatGPT capture sees the final Daybreak body after gateway normalization without consuming the stream', async (t) => {
    const recorder = new ResponsesRequestRecorder();
    const rows = [];
    const wire = [];
    t.mock.method(globalThis, 'fetch', async (target, init) => {
        assert.equal(target, url);
        assert.equal(new Headers(init.headers).get('x-htp-daybreak-blue'), null);
        wire.push(JSON.parse(init.body));

        return offlineResponse(wire.length);
    });
    const model = new ChatGptGateway(async () => ({
        accountId: 'private-account',
        accessToken: 'private-token',
    })).resolveLanguageModel({ apiKey: 'private-account', modelId: 'gpt-6-sol' });

    await withResponsesRequestCapture(
        { recorder, scope: 'private-scope', record: (row) => rows.push(row) },
        async () => {
            for (const daybreakBlue of [false, true]) {
                const { stream } = await model.doStream({
                    prompt: [
                        { role: 'system', content: 'Private fixture' },
                        { role: 'user', content: [{ type: 'text', text: 'OK' }] },
                    ],
                    temperature: 0.2,
                    maxOutputTokens: 2,
                    providerOptions: { htp: { daybreakBlue } },
                    tools: [{ type: 'function', name: 'read', inputSchema: { type: 'object', properties: {} } }],
                });
                const parts = await Array.fromAsync(stream);
                assert.equal(parts.at(-1).type, 'finish');
                assert.equal(parts.at(-1).usage.inputTokens.cacheWrite, 256);
            }
        },
    );
    assert.equal(wire[0].input[0].role, 'developer');
    assert.equal(wire[0].tools[0].type, 'namespace');
    assert.equal(Object.hasOwn(wire[0], 'temperature'), false);
    assert.equal(Object.hasOwn(wire[0], 'max_output_tokens'), false);
    assert.equal(wire[0].store, false);
    assert.deepEqual(wire[1].access_programs, { cyber: 'daybreak_blue' });
    assert.equal(rows[1].changes.settings, 'changed');
    assert.equal(rows[1].changes.tools, 'unchanged');
    assert.equal(rows[1].changes.input, 'unchanged');
    assert.equal(rows[1].request.bytes, Buffer.byteLength(JSON.stringify(wire[1])));
    assert.deepEqual(rows[1].changes, {
        request: 'changed',
        input: 'unchanged',
        instructions: 'unchanged',
        tools: 'unchanged',
        settings: 'changed',
    });
    assert.doesNotMatch(JSON.stringify(rows), /private-|Private fixture|Bearer|access_programs/u);
});

test('unsupported endpoints, malformed bodies and a failing diagnostic sink preserve fetch and cancellation', async (t) => {
    const response = new Response('untouched');
    const controller = new AbortController();
    const signal = controller.signal;
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (target, init) => {
        calls.push({ target, init });

        return response;
    });
    await withResponsesRequestCapture(
        {
            recorder: new ResponsesRequestRecorder(),
            scope: 'fixture',
            record: () => {
                throw new Error('sink failed');
            },
        },
        async () => {
            for (const [target, text] of [
                [url, body()],
                [url, '{'],
                ['https://other.test/responses', body()],
            ]) {
                const result = await fetchWithDaybreak(target, { body: text, signal });
                assert.equal(result, response);
                assert.equal(result.bodyUsed, false);
                assert.equal(calls.at(-1).init.body, text);
                assert.equal(calls.at(-1).init.signal, signal);
            }
        },
    );
    controller.abort();
    assert.equal(calls[0].init.signal.aborted, true);
});

test('native sampled context emits exportable wire events, and disabled tracing emits none', async (t) => {
    initContextStorage();
    const events = [];
    let tracingEnabled = false;
    const observability = new Observability({
        configs: {
            local: {
                serviceName: 'wire-test',
                sampling: { type: 'custom', sampler: () => tracingEnabled },
                exporters: [
                    { id: 'fixture', name: 'fixture', exportTracingEvent: async (event) => events.push(event) },
                ],
            },
        },
    });

    t.after(() => observability.shutdown());
    const instance = observability.getDefaultInstance();

    for (const enabled of [false, true]) {
        tracingEnabled = enabled;
        const span = instance.startSpan({
            type: SpanType.AGENT_RUN,
            name: 'fixture',
            metadata: { threadId: 'thread', resourceId: 'resource' },
        });

        await executeWithContext({ span, fn: async () => recordResponsesRequest(url, { body: body() }) });
        span.end();
    }

    await observability.flush();
    const recorded = events.filter((event) => event.exportedSpan.name === 'htp.responses-request');
    assert.equal(recorded.length, 1);
    const exported = recorded[0].exportedSpan;
    const rows = responsesRequestDiagnostics([
        { traceId: exported.traceId, spans: [{ ...exported, spanId: exported.id, startedAt: exported.startTime }] },
    ]);

    assert.equal(rows.length, 1);
    assert.equal(rows[0].request.inputItems, 1);
    assert.ok(rows[0].parentSpanId);
    assert.doesNotMatch(JSON.stringify(rows), /Private fixture/u);
    assert.deepEqual(
        responsesRequestDiagnostics([
            { traceId: 'x', spans: [{ name: 'htp.responses-request', spanId: 'x', output: '[truncated]' }] },
        ]),
        [],
    );
});

test('offline comparison uses identical and append controls, reports reads and writes separately, and stops at budget', async (t) => {
    t.mock.method(globalThis, 'fetch', () => assert.fail('offline mode must never send HTTP requests'));
    const report = await main(['--token-budget', '4100']);
    assert.equal(report.mode, 'offline-synthetic');
    assert.equal(report.stop, 'token-budget');
    assert.equal(report.trials.length, 2);
    assert.equal(report.reportedTokens, 4100);
    assert.deepEqual(report.trials[1].usage, {
        inputTokens: 2048,
        outputTokens: 2,
        cachedInputTokens: 1024,
        cacheWriteTokens: 256,
    });
    assert.equal(report.trials[1].wire[0].changes.request, 'unchanged');
    const complete = await main([]);
    assert.deepEqual(
        complete.trials.map((row) => row.control),
        ['baseline', 'identical', 'append-only', 'identical'],
    );
    assert.equal(complete.trials[2].wire[0].appendOnly, true);
    assert.equal(complete.trials[3].wire[0].changes.request, 'unchanged');
    assert.equal(complete.trials[0].responseId, 'resp_fixture_0');
    assert.equal((await main(['--token-budget', '1'])).trials.length, 1, 'one in-flight request can overshoot');
});

test('credential, organization and project changes separate otherwise identical requests', async () => {
    const rows = [];
    await withResponsesRequestCapture(
        { recorder: new ResponsesRequestRecorder(), scope: 'thread', record: (row) => rows.push(row) },
        async () => {
            for (const token of ['first-private-token', 'second-private-token', 'second-private-token']) {
                recordResponsesRequest(url, { body: body(), headers: { Authorization: `Bearer ${token}` } });
            }

            for (const extra of [{ 'openai-organization': 'private-org' }, { 'openai-project': 'private-project' }]) {
                recordResponsesRequest(url, {
                    body: body(),
                    headers: { Authorization: 'Bearer second-private-token', ...extra },
                });
            }
        },
    );
    assert.equal(rows.length, 5);
    assert.equal(rows[1].previousSequence, undefined);
    assert.notEqual(rows[0].request.fingerprint, rows[1].request.fingerprint);
    assert.equal(rows[2].previousSequence, rows[1].sequence);
    assert.equal(rows[2].changes.request, 'unchanged');

    for (const index of [3, 4]) {
        assert.equal(rows[index].previousSequence, undefined);
        assert.notEqual(rows[index].request.fingerprint, rows[2].request.fingerprint);
    }

    assert.doesNotMatch(JSON.stringify(rows), /private-token|private-org|private-project|Bearer/u);
});

test('real Mastra model invocation attaches wire events to the sampled inference trace', async (t) => {
    const events = [];
    const observability = new Observability({
        configs: {
            local: {
                serviceName: 'agent-wire-test',
                exporters: [
                    { id: 'fixture', name: 'fixture', exportTracingEvent: async (event) => events.push(event) },
                ],
            },
        },
    });

    t.after(() => observability.shutdown());
    t.mock.method(globalThis, 'fetch', async () => offlineResponse(0));
    const model = new ChatGptGateway(async () => ({
        accountId: 'fixture',
        accessToken: 'fixture',
    })).resolveLanguageModel({ apiKey: 'fixture', modelId: 'gpt-6-sol' });
    const agent = new Agent({ id: 'fixture', name: 'fixture', instructions: 'Private agent instruction', model });
    const mastra = new Mastra({ agents: { agent }, observability });
    const result = await mastra.getAgent('agent').stream('Reply OK', {
        tracingOptions: { metadata: { threadId: 'fixture-thread', resourceId: 'fixture-resource' } },
    });

    await result.text;
    await observability.flush();
    const wire = events.find((event) => event.exportedSpan.name === 'htp.responses-request')?.exportedSpan;
    assert.ok(wire, 'native agent model context must reach final fetch');
    assert.equal(wire.metadata.threadId, 'fixture-thread');
    const parent = events.find((event) => event.exportedSpan.id === wire.parentSpanId)?.exportedSpan;
    assert.ok(parent, 'the request event must have a recorded parent');
    assert.equal(parent.traceId, wire.traceId);
});

test('opt-in provider comparisons preserve native diagnostics and use only completed response IDs', async () => {
    let index = 0;
    const bodies = [];
    const model = createOpenAI({
        apiKey: 'fixture',
        fetch: async (target, init) => {
            bodies.push(JSON.parse(init.body));
            recordResponsesRequest(target, init);

            return offlineResponse(index++, {
                type: 'cache_miss',
                reason: 'tools_changed',
                comparison_reusable_tokens: 1500,
                cache_missed_tokens: 1000,
            });
        },
    }).responses('fixture');
    const report = await runPromptCacheComparison({
        model,
        tokenBudget: 10_000,
        requests: 4,
        providerComparison: true,
    });

    assert.equal(report.stop, 'request-limit');
    assert.equal(bodies[0].prompt_cache_options, undefined);
    assert.deepEqual(bodies[1].prompt_cache_options, { comparison_response_id: 'resp_fixture_0' });
    assert.deepEqual(bodies[3].prompt_cache_options, { comparison_response_id: 'resp_fixture_2' });
    assert.equal(
        bodies.some((row) => row.previous_response_id),
        false,
    );
    assert.deepEqual(report.trials[1].providerDiagnostic, {
        type: 'cache_miss',
        reason: 'tools_changed',
        comparisonReusableTokens: 1500,
        cacheMissedTokens: 1000,
    });
});

test('comparison rejects invalid bounds before dispatch and stops on errors or unknown usage without retry', async () => {
    const model = { doStream: () => assert.fail('invalid bounds must not dispatch') };

    for (const tokenBudget of [0, -1, 1.5, NaN, Infinity]) {
        await assert.rejects(runPromptCacheComparison({ model, tokenBudget }), /positive integer/u);
    }

    for (const requests of [1, 21, 2.5]) {
        await assert.rejects(runPromptCacheComparison({ model, tokenBudget: 1, requests }), /2–20/u);
    }

    let calls = 0;
    const broken = {
        doStream: async () => {
            calls += 1;

            throw new Error('Private credential and body');
        },
    };
    const failed = await runPromptCacheComparison({ model: broken, tokenBudget: 100 });
    assert.equal(calls, 1);
    assert.equal(failed.stop, 'provider-error');
    assert.doesNotMatch(JSON.stringify(failed), /Private credential/u);
    const unknown = await runPromptCacheComparison({
        model: {
            doStream: async () => ({
                stream: new ReadableStream({
                    start(c) {
                        c.close();
                    },
                }),
            }),
        },
        tokenBudget: 100,
    });

    assert.equal(unknown.stop, 'unknown-usage');
    assert.equal(unknown.trials.length, 1);
    assert.equal(unknown.reportedTokens, 0);
});

test('provider comparison stops on missing IDs or incomplete responses while retaining reported usage', async () => {
    for (const [reason, responseId, expected] of [
        ['stop', undefined, 'missing-response-id'],
        ['length', 'resp_incomplete', 'incomplete-response'],
    ]) {
        const model = {
            doStream: async () => ({
                stream: new ReadableStream({
                    start(controller) {
                        controller.enqueue({
                            type: 'finish',
                            finishReason: { unified: reason },
                            usage: { inputTokens: { total: 32 }, outputTokens: { total: 2 } },
                            providerMetadata: { openai: { responseId } },
                        });
                        controller.close();
                    },
                }),
            }),
        };
        const report = await runPromptCacheComparison({ model, tokenBudget: 1000, providerComparison: true });
        assert.equal(report.stop, expected);
        assert.equal(report.trials.length, 1);
        assert.equal(report.reportedTokens, 34);
        assert.equal(report.usageComplete, true);
    }
});

test('missing provider cache accounting remains unknown despite SDK zero normalization', async () => {
    const model = createOpenAI({
        apiKey: 'fixture',
        fetch: async () =>
            new Response(
                `data: ${JSON.stringify({
                    type: 'response.completed',
                    response: { usage: { input_tokens: 2048, output_tokens: 2 } },
                })}\n\n`,
                { headers: { 'Content-Type': 'text/event-stream' } },
            ),
    }).responses('fixture');
    const report = await runPromptCacheComparison({ model, tokenBudget: 1 });
    assert.equal(report.reportedTokens, 2050);
    assert.equal(report.trials[0].usage.cachedInputTokens, undefined);
    assert.equal(report.trials[0].usage.cacheWriteTokens, undefined);
});
