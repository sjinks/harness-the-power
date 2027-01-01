import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ReadableStream } from 'node:stream/web';
import test from 'node:test';
import { Agent } from '@mastra/core/agent';
import { ModelRouterLanguageModel } from '@mastra/core/llm';
import { Mastra } from '@mastra/core/mastra';
import { MASTRA_RESOURCE_ID_KEY, MASTRA_THREAD_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { LibSQLStore } from '@mastra/libsql';
import { TokenCounter } from '@mastra/memory/processors';
import { Observability } from '@mastra/observability';
import { z } from 'zod';
import { RollingMemory } from '../dist/runtime/rolling-compaction.js';

// Only the external model is synthetic: use native streaming, run bookkeeping,
// token estimation, memory selection, and durable checkpoint persistence.
function streamedModel(modelId, decide) {
    return {
        specificationVersion: 'v2',
        provider: 'fixture',
        modelId,
        supportedUrls: {},
        async doGenerate() {
            throw new Error('Streaming is required');
        },
        async doStream(options) {
            const result = await decide(options);

            return {
                stream: new ReadableStream({
                    start(controller) {
                        controller.enqueue({ type: 'stream-start', warnings: [] });

                        if (result.call) {
                            const input = '{}';
                            controller.enqueue({ type: 'tool-input-start', id: 'compact-call', toolName: 'compact' });
                            controller.enqueue({ type: 'tool-input-delta', id: 'compact-call', delta: input });
                            controller.enqueue({ type: 'tool-input-end', id: 'compact-call' });
                            controller.enqueue({
                                type: 'tool-call',
                                toolCallId: 'compact-call',
                                toolName: 'compact',
                                input,
                            });
                        } else {
                            controller.enqueue({ type: 'text-start', id: 'answer' });
                            controller.enqueue({ type: 'text-delta', id: 'answer', delta: result.text });
                            controller.enqueue({ type: 'text-end', id: 'answer' });
                        }

                        controller.enqueue({
                            type: 'finish',
                            finishReason: result.reason ?? (result.call ? 'tool-calls' : 'stop'),
                            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
                        });
                        controller.close();
                    },
                }),
            };
        },
    };
}

function promptText(prompt) {
    return prompt
        .filter((message) => message.role === 'user')
        .flatMap((message) => message.content)
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n');
}

async function fixture(t, strategy, decide, { budget = 2_000, threshold = 100_000, keepRecentTokens = 0 } = {}) {
    const storage = new LibSQLStore({ id: randomUUID(), url: 'file::memory:' });
    t.after(() => storage.close());
    const gateway = {
        id: 'fixture',
        name: 'Summary review fixture',
        handlesModel: (id) => id.startsWith('fixture/'),
        getApiKey: async () => 'fixture',
        fetchProviders: async () => ({}),
        buildUrl: () => undefined,
        resolveLanguageModel: ({ modelId }) => streamedModel(modelId, (options) => decide(modelId, options)),
    };
    const memory = new RollingMemory(storage, [gateway], {
        strategy,
        modelId: 'fixture/worker',
        summaryModelId: 'fixture/summary',
        budget,
        threshold,
        keepRecentTokens,
    });
    const threadId = randomUUID();
    const resourceId = randomUUID();
    await memory.createThread({ threadId, resourceId });
    const message = (id, role, value, second) => ({
        id,
        threadId,
        resourceId,
        role,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, second)),
        content: { format: 2, parts: [{ type: 'text', text: value }] },
    });
    const seed = async (value) => {
        await memory.saveMessages({
            messages: [
                message('older-user', 'user', 'Inspect prior output.', 0),
                message('dense-output', 'assistant', value, 1),
                message('latest-user', 'user', 'Continue with the latest request.', 2),
                message('latest-answer', 'assistant', 'Latest work.', 3),
            ],
        });
    };

    return { storage, gateway, memory, threadId, resourceId, message, seed };
}

for (const strategy of ['pi', 'codex']) {
    test(`${strategy} packs fitting consecutive messages into one summary without changing raw history`, async (t) => {
        const requests = [];
        const f = await fixture(
            t,
            strategy,
            async (_modelId, options) => {
                requests.push(promptText(options.prompt));

                return {
                    text: 'Goal: fix delivery; preserve cancellation, retry-after and unresolved multipart delivery.',
                };
            },
            { budget: 40_000 },
        );
        const messages = Array.from({ length: 40 }, (_, i) =>
            f.message(`history-${i}`, i % 2 ? 'assistant' : 'user', `Evidence ${i}: preserve identifier PATH_${i}.`, i),
        );

        await f.memory.saveMessages({ messages });
        const before = await f.memory.recall({ threadId: f.threadId, resourceId: f.resourceId, perPage: 100 });
        // Observe estimator work without replacing its results or using timing.
        let measuredCharacters = 0;
        const countString = TokenCounter.prototype.countString;
        const measure = t.mock.method(TokenCounter.prototype, 'countString', function (text) {
            if (text.includes('<conversation-segment index=')) {
                measuredCharacters += text.length;
            }

            return countString.call(this, text);
        });

        assert.equal(await f.memory.compact(f.threadId, f.resourceId), true);
        measure.mock.restore();
        assert.equal(requests.length, 1, 'all eligible messages fit the measured request budget together');
        assert.ok(
            measuredCharacters <= requests[0].length * 8,
            'batch sizing measures a bounded multiple of the final input, not every growing prefix',
        );
        const expected = messages.slice(0, strategy === 'pi' ? -2 : -1);
        const segments = [
            ...requests[0].matchAll(
                /<conversation-segment[^>]*>\n\[Message [^\n]+\]\n([^]*?)\n<\/conversation-segment>/g,
            ),
        ];

        assert.deepEqual(
            segments.map((segment) => JSON.parse(segment[1])),
            expected.map((message) => ({
                id: message.id,
                role: message.role,
                content: [message.content.parts[0].text],
            })),
            'the provider receives every eligible message exactly once, in chronological order',
        );
        const checkpoint = (await f.memory.getThreadById({ threadId: f.threadId })).metadata.htpCompactionCheckpoints[
            strategy
        ];

        assert.deepEqual(
            checkpoint.summarizedMessageIds,
            expected.map((message) => message.id),
        );
        assert.deepEqual(
            (await f.memory.recall({ threadId: f.threadId, resourceId: f.resourceId, perPage: 100 })).messages,
            before.messages,
        );
    });

    for (const externalRequest of [false, true]) {
        test(`${strategy} reserves checkpoint space and growth room ${externalRequest ? 'including unstored active input' : 'for an oversized recent tail'}`, async (t) => {
            let calls = 0;
            const summary = 'Critical previous decision. '.repeat(500);
            assert.ok(new TokenCounter().countString(summary) <= 4096, 'the fixture obeys the summary output cap');
            const f = await fixture(
                t,
                strategy,
                async () => {
                    calls++;

                    return {
                        text: summary,
                    };
                },
                { budget: 40_000, threshold: 23_616, keepRecentTokens: 20_000 },
            );
            const messages = Array.from({ length: 40 }, (_, i) =>
                f.message(
                    `turn-${i}`,
                    i % 2 ? 'assistant' : 'user',
                    `Requirement ${i}. ${'Evidence and exact paths must remain available. '.repeat(100)}`,
                    i,
                ),
            );

            await f.memory.saveMessages({ messages });
            const active = externalRequest
                ? f.message('unstored-user', 'user', 'Current requirement. '.repeat(800), 50)
                : undefined;

            assert.equal(
                await f.memory.compact(f.threadId, f.resourceId, undefined, {
                    referenceMessages: active ? [active] : [],
                }),
                true,
            );
            const context = await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId });
            assert.ok(
                f.memory.countMessages([...context.messages, ...(active ? [active] : [])], 'fixture/worker') < 17_712,
                'raw context, full checkpoint and current request stay below 75% of the trigger',
            );
            assert.ok(
                context.messages.some((message) => message.id === 'turn-38'),
                'the latest user request remains visible',
            );
            assert.ok(calls > 0);
            assert.equal(
                (await f.memory.recall({ threadId: f.threadId, resourceId: f.resourceId, perPage: 100 })).messages
                    .length,
                40,
            );
        });
    }

    for (const failure of ['provider failure', 'cancellation']) {
        test(`${strategy} leaves all history uncommitted when a later summary batch encounters ${failure}`, async (t) => {
            const abort = new AbortController();
            let calls = 0;
            const f = await fixture(t, strategy, async () => {
                calls++;

                if (calls === 2) {
                    if (failure === 'provider failure') throw new Error('Second batch unavailable');
                    abort.abort();
                }

                return { text: 'First batch completed but must remain uncommitted.' };
            });

            await f.seed('界'.repeat(5_000));
            const before = await f.memory.recall({ threadId: f.threadId, resourceId: f.resourceId, perPage: 100 });
            assert.equal(await f.memory.compact(f.threadId, f.resourceId, undefined, { signal: abort.signal }), false);
            assert.equal(calls, 2, 'the failure occurs after a successful earlier batch and stops further requests');
            assert.equal(
                (await f.memory.getThreadById({ threadId: f.threadId })).metadata?.htpCompactionCheckpoints,
                undefined,
            );
            assert.deepEqual(
                (await f.memory.recall({ threadId: f.threadId, resourceId: f.resourceId, perPage: 100 })).messages,
                before.messages,
            );
            assert.equal(
                (await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId })).hasObservations,
                false,
            );
        });
    }

    test(`${strategy} counts complete optional tool exchanges before spending recent-history headroom`, async (t) => {
        const f = await fixture(t, strategy, async () => ({ text: 'Critical previous decision. '.repeat(500) }), {
            budget: 40_000,
            threshold: 23_616,
            keepRecentTokens: 20_000,
        });

        await f.seed('Older completed evidence.');
        const request = f.message('large-request', 'user', 'Inspect the large output.', 4);
        const result = f.message('large-result', 'assistant', '', 5);
        const payload = '界'.repeat(16_000);
        result.content.parts = [
            {
                type: 'tool-invocation',
                toolInvocation: {
                    state: 'result',
                    toolCallId: 'large-inspection',
                    toolName: 'inspect',
                    args: {},
                    result: payload,
                },
            },
        ];
        const active = f.message('current-user', 'user', 'Continue current work.', 6);
        const answer = f.message('current-answer', 'assistant', 'Work remains active.', 7);
        await f.memory.saveMessages({ messages: [request, result, active, answer] });
        assert.equal(
            await f.memory.compact(f.threadId, f.resourceId, undefined, {
                activeMessageIds: [active.id, answer.id],
                referenceMessages: [active],
            }),
            true,
        );
        const context = await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId });
        assert.ok(f.memory.countMessages(context.messages, 'fixture/worker') < 17_712);
        assert.ok(
            !context.messages.some((row) => row.id === result.id || row.id === request.id),
            'the oversized optional exchange is summarized as a whole',
        );
        assert.ok([active.id, answer.id].every((id) => context.messages.some((row) => row.id === id)));
        const raw = await f.memory.recall({ threadId: f.threadId, resourceId: f.resourceId, perPage: 100 });
        assert.equal(raw.messages.find((row) => row.id === result.id).content.parts[0].toolInvocation.result, payload);
    });

    test(`${strategy} preserves oversized active input and unfinished exchanges even when they exhaust headroom`, async (t) => {
        const f = await fixture(t, strategy, async () => ({ text: 'Older evidence inspected.' }), {
            budget: 40_000,
            threshold: 2_000,
            keepRecentTokens: 1_000_000,
        });

        await f.seed('Earlier completed evidence. '.repeat(100));
        const pendingUser = f.message('pending-user', 'user', 'Inspect /fixture/pending.json.', 4);
        const pendingCall = f.message('pending-call', 'assistant', '', 5);
        pendingCall.content.parts = [
            {
                type: 'tool-invocation',
                toolInvocation: {
                    state: 'call',
                    toolCallId: 'pending-inspection',
                    toolName: 'inspect',
                    args: { path: '/fixture/pending.json' },
                },
            },
        ];
        const active = f.message('active-user', 'user', `CURRENT_REQUEST ${'界'.repeat(3_000)}`, 6);
        await f.memory.saveMessages({ messages: [pendingUser, pendingCall, active] });
        assert.equal(
            await f.memory.compact(f.threadId, f.resourceId, undefined, {
                activeMessageIds: [active.id],
                referenceMessages: [active],
            }),
            true,
        );
        const context = await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId });

        for (const original of [pendingUser, active]) {
            assert.equal(
                context.messages.find((row) => row.id === original.id)?.content.parts[0]?.text,
                original.content.parts[0].text,
            );
        }

        assert.deepEqual(
            context.messages.find((row) => row.id === pendingCall.id)?.content.parts[0]?.toolInvocation,
            pendingCall.content.parts[0].toolInvocation,
        );
        assert.ok(
            f.memory.countMessages(context.messages, 'fixture/worker') > 2_000,
            'mandatory content takes precedence over the growth target',
        );
        const checkpoint = (await f.memory.getThreadById({ threadId: f.threadId })).metadata.htpCompactionCheckpoints[
            strategy
        ];

        assert.ok(
            [pendingUser.id, pendingCall.id, active.id].every((id) => !checkpoint.summarizedMessageIds.includes(id)),
        );
    });
    test(`${strategy} replays overflowing batch tails when complete estimates exceed incremental estimates`, async (t) => {
        const requests = [];
        const countString = TokenCounter.prototype.countString;
        // Simulate a boundary-sensitive estimator: isolated chunks fit, but
        // complete requests containing multiple chunks exceed the input budget.
        t.mock.method(TokenCounter.prototype, 'countString', function (text) {
            const segments = [...text.matchAll(/<conversation-segment index=/g)].length;

            if (text.includes(`Strategy: ${strategy}.`) && segments > 1) {
                return 20_001;
            }

            return countString.call(this, text);
        });
        const f = await fixture(
            t,
            strategy,
            async (_modelId, options) => {
                const prompt = promptText(options.prompt);
                requests.push(prompt);
                assert.equal([...prompt.matchAll(/<conversation-segment index=/g)].length, 1);

                return { text: 'Earlier evidence retained.' };
            },
            { budget: 40_000 },
        );
        const messages = Array.from({ length: 10 }, (_, i) =>
            f.message(`boundary-${i}`, i % 2 ? 'assistant' : 'user', `Evidence ${i}.`, i),
        );

        await f.memory.saveMessages({ messages });
        assert.equal(await f.memory.compact(f.threadId, f.resourceId), true);
        const expected = messages.slice(0, strategy === 'pi' ? -2 : -1);
        assert.deepEqual(
            requests.flatMap((prompt) => [...prompt.matchAll(/\[Message ([^ ]+) /g)].map((match) => match[1])),
            expected.map((message) => message.id),
            'overflow recovery neither drops nor duplicates the unused tail',
        );
    });

    test(`${strategy} cancellation during batch measurement sends no summary and commits no checkpoint`, async (t) => {
        const abort = new AbortController();
        let requests = 0;
        const f = await fixture(
            t,
            strategy,
            async () => {
                requests += 1;

                return { text: 'Must not be committed.' };
            },
            { budget: 40_000 },
        );

        await f.memory.saveMessages({
            messages: Array.from({ length: 20 }, (_, i) =>
                f.message(`cancel-${i}`, i % 2 ? 'assistant' : 'user', `Evidence ${i}.`, i),
            ),
        });
        const countString = TokenCounter.prototype.countString;
        t.mock.method(TokenCounter.prototype, 'countString', function (text) {
            if (text.includes('[Message cancel-4 ')) {
                abort.abort();
            }

            return countString.call(this, text);
        });
        assert.equal(await f.memory.compact(f.threadId, f.resourceId, undefined, { signal: abort.signal }), false);
        assert.equal(abort.signal.aborted, true, 'cancellation occurs during preparation');
        assert.equal(requests, 0);
        const thread = await f.memory.getThreadById({ threadId: f.threadId });
        assert.equal(thread.metadata?.htpCompactionCheckpoints?.[strategy], undefined);
    });

    for (const [kind, payload] of [
        ['CJK', '界'.repeat(6_000)],
        ['compact JSON', JSON.stringify(Array.from({ length: 600 }, (_, id) => ({ id, ok: false })))],
    ]) {
        test(`${strategy} splits dense ${kind} by the complete prompt budget without losing source text`, async (t) => {
            const requests = [];
            const counter = new TokenCounter();
            const denseMeasurements = [];
            const countString = TokenCounter.prototype.countString;
            const measure = t.mock.method(TokenCounter.prototype, 'countString', function (text) {
                if (text.includes('[Message dense-output (assistant), text segment ')) denseMeasurements.push(text);

                return countString.call(this, text);
            });
            const f = await fixture(t, strategy, async (_modelId, options) => {
                requests.push(options.prompt);
                // Both growing and shrinking checkpoints change later fixed costs.
                const repetitions = [1, 8, 2, 10][Math.min(requests.length - 1, 3)];

                return { text: 'Goal: preserve every exact identifier and unresolved failure. '.repeat(repetitions) };
            });

            await f.seed(payload);
            assert.equal(await f.memory.compact(f.threadId, f.resourceId), true);
            measure.mock.restore();
            const segments = requests.flatMap((prompt) => {
                const combined = prompt
                    .map((message) => (message.role === 'system' ? message.content : promptText([message])))
                    .join('\n');

                assert.ok(
                    counter.countString(combined) <= 1_000,
                    'system instructions and complete user prompt fit half the conversation budget',
                );
                const match =
                    /<conversation-segment[^>]*>\n\[Message dense-output \(assistant\), text segment \d+\]\n([\s\S]*?)\n<\/conversation-segment>/.exec(
                        promptText(prompt),
                    );

                return match ? [match[1]] : [];
            });

            assert.ok(segments.length > 1, 'dense output requires more than one model request');
            assert.ok(
                denseMeasurements.length <= segments.length * 3 + 16,
                'chunk sizing, single-chunk checks, and final verification reuse bounds instead of repeating large probes',
            );
            assert.ok(
                segments.length < 100,
                'the short first message or final chunk never limits later segments to its remaining length',
            );
            assert.equal(
                segments.join(''),
                JSON.stringify({ id: 'dense-output', role: 'assistant', content: [payload] }),
            );
            const raw = await f.memory.recall({ threadId: f.threadId, resourceId: f.resourceId, perPage: 100 });
            assert.equal(raw.messages.find((message) => message.id === 'dense-output').content.parts[0].text, payload);
            const context = await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId });
            assert.ok(!context.messages.some((message) => message.id === 'dense-output'));
        });
    }

    for (const [budget, cap, target] of [
        [800, 128, 96],
        [2_000, 300, 225],
        [40_000, 4096, 3072],
    ]) {
        test(`${strategy} gives every summary segment a ${target}-token target below its ${cap}-token cap`, async (t) => {
            const requests = [];
            const f = await fixture(
                t,
                strategy,
                async (_modelId, options) => {
                    requests.push(options);

                    return { text: 'Prior output inspected; continue the latest request.' };
                },
                { budget },
            );

            await f.seed('Historical evidence.');
            assert.equal(await f.memory.compact(f.threadId, f.resourceId), true);
            assert.ok(requests.length > 0);

            for (const request of requests) {
                assert.equal(request.maxOutputTokens, cap);
                assert.ok(promptText(request.prompt).includes(`target at most ${target} tokens`));
                assert.ok(promptText(request.prompt).includes(`hard output cap of ${cap} tokens`));
                assert.match(
                    promptText(request.prompt),
                    /prioritize current request and constraints, unresolved work and blockers/,
                );
                assert.match(promptText(request.prompt), /Name omitted categories so the worker can consult history/);
            }
        });
    }

    test(`${strategy} retries only the truncated segment with a smaller target and commits completed output`, async (t) => {
        const requests = [];
        const counter = new TokenCounter();
        const f = await fixture(t, strategy, async (_modelId, options) => {
            requests.push(promptText(options.prompt));
            assert.equal(options.maxOutputTokens, 300);
            const completePrompt = options.prompt
                .map((message) => (message.role === 'system' ? message.content : promptText([message])))
                .join('\n');

            assert.ok(counter.countString(completePrompt) <= 1_000, 'each attempt fits the complete input budget');

            return requests.length === 2
                ? { text: 'PARTIAL_MUST_NOT_COMMIT', reason: 'length' }
                : { text: 'Complete summary preserving earlier facts.' };
        });

        await f.seed('Historical evidence. '.repeat(200));
        const rawBefore = await f.memory.recall({ threadId: f.threadId, resourceId: f.resourceId, perPage: 100 });
        assert.equal(await f.memory.compact(f.threadId, f.resourceId), true);
        assert.ok(requests.length >= 3, 'the later truncated batch is retried after a completed earlier batch');
        assert.match(requests[1], /target at most 225 tokens/);
        assert.match(requests[2], /target at most 112 tokens/);
        assert.equal(
            requests[2].replace('target at most 112 tokens', 'target at most 225 tokens'),
            requests[1],
            'retry preserves the same segment, previous checkpoint and references',
        );
        const thread = await f.memory.getThreadById({ threadId: f.threadId });
        assert.equal(
            thread.metadata.htpCompactionCheckpoints[strategy].summary,
            'Complete summary preserving earlier facts.',
        );
        const context = await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId });
        assert.equal(context.hasObservations, true);
        assert.doesNotMatch(JSON.stringify(context), /PARTIAL_MUST_NOT_COMMIT/);
        const rawAfter = await f.memory.recall({ threadId: f.threadId, resourceId: f.resourceId, perPage: 100 });
        assert.deepEqual(rawAfter.messages, rawBefore.messages);
    });

    for (const failure of ['cancelled', 'error', 'content-filter', 'empty']) {
        test(`${strategy} does not retry a ${failure} summary`, async (t) => {
            const abort = new AbortController();
            let calls = 0;
            const f = await fixture(t, strategy, async () => {
                calls++;
                if (failure === 'error') throw new Error('Provider unavailable');
                if (failure === 'cancelled') abort.abort();
                let reason = 'stop';

                if (failure === 'cancelled') {
                    reason = 'length';
                } else if (failure === 'content-filter') {
                    reason = 'content-filter';
                }

                return {
                    text: failure === 'empty' ? '' : 'Incomplete summary',
                    reason,
                };
            });

            await f.seed('Historical evidence.');
            assert.equal(await f.memory.compact(f.threadId, f.resourceId, undefined, { signal: abort.signal }), false);
            assert.equal(calls, 1);
            assert.equal(
                (await f.memory.getThreadById({ threadId: f.threadId })).metadata?.htpCompactionCheckpoints,
                undefined,
            );
            assert.equal(
                (await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId })).messages.length,
                4,
            );
        });
    }

    test(`${strategy} rejects length-truncated tool calls without retrying or changing history`, async (t) => {
        let calls = 0;
        const f = await fixture(t, strategy, async () => {
            calls++;

            return { call: true, reason: 'length' };
        });

        await f.seed('Historical evidence.');
        const before = await f.memory.recall({ threadId: f.threadId, resourceId: f.resourceId, perPage: 100 });
        const beforeContext = await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId });
        assert.equal(await f.memory.compact(f.threadId, f.resourceId), false);
        assert.equal(calls, 1, 'a tool call makes length-truncated output ineligible for retry');
        assert.equal(
            (await f.memory.getThreadById({ threadId: f.threadId })).metadata?.htpCompactionCheckpoints,
            undefined,
        );
        const after = await f.memory.recall({ threadId: f.threadId, resourceId: f.resourceId, perPage: 100 });
        assert.deepEqual(after.messages, before.messages);
        const context = await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId });
        assert.deepEqual(context.messages, beforeContext.messages);
    });

    test(`${strategy} cancellation between summary attempts prevents retry and preserves history`, async (t) => {
        const abort = new AbortController();
        let calls = 0;
        const f = await fixture(t, strategy, async () => {
            calls++;

            return { text: 'TRUNCATED_INTERNAL_SUMMARY', reason: 'length' };
        });

        f.memory.__setLogger({
            debug(message) {
                if (message === 'Retrying truncated compaction summary with a smaller target') abort.abort();
            },
            info() {},
            warn() {},
            error() {},
        });
        await f.seed('Historical evidence.');
        const before = await f.memory.recall({ threadId: f.threadId, resourceId: f.resourceId, perPage: 100 });
        const beforeContext = await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId });
        assert.equal(await f.memory.compact(f.threadId, f.resourceId, undefined, { signal: abort.signal }), false);
        assert.equal(abort.signal.aborted, true, 'cancellation happens after the first truncation is recognized');
        assert.equal(calls, 1, 'cancellation before the retry prevents a second provider request');
        assert.equal(
            (await f.memory.getThreadById({ threadId: f.threadId })).metadata?.htpCompactionCheckpoints,
            undefined,
        );
        const after = await f.memory.recall({ threadId: f.threadId, resourceId: f.resourceId, perPage: 100 });
        assert.deepEqual(after.messages, before.messages);
        const context = await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId });
        assert.deepEqual(context.messages, beforeContext.messages);
    });

    test(`${strategy} rejects capped partial output and preserves the completed checkpoint and raw history`, async (t) => {
        let truncate = false;
        let calls = 0;
        const f = await fixture(t, strategy, async (_modelId, options) => {
            calls += 1;
            assert.equal(options.maxOutputTokens, 300);

            return truncate
                ? { text: 'PARTIAL_CHECKPOINT_MUST_NOT_COMMIT', reason: 'length' }
                : { text: 'Completed checkpoint of historical work.' };
        });

        await f.seed('Historical evidence.');
        assert.equal(await f.memory.compact(f.threadId, f.resourceId), true);
        const previous = (await f.memory.getThreadById({ threadId: f.threadId, resourceId: f.resourceId })).metadata
            .htpCompactionCheckpoints[strategy];

        await f.memory.saveMessages({
            messages: [
                f.message('next-user', 'user', 'Continue the next task.', 4),
                f.message('next-answer', 'assistant', 'Next task remains active.', 5),
            ],
        });
        const before = await f.memory.recall({ threadId: f.threadId, resourceId: f.resourceId, perPage: 100 });
        const beforeContext = await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId });
        truncate = true;
        const callsBefore = calls;
        assert.equal(await f.memory.compact(f.threadId, f.resourceId), false);
        assert.equal(
            calls - callsBefore,
            2,
            'truncation stops with bounded work and never accepts a partial checkpoint',
        );
        const thread = await f.memory.getThreadById({ threadId: f.threadId, resourceId: f.resourceId });
        assert.deepEqual(thread.metadata.htpCompactionCheckpoints[strategy], previous);
        const after = await f.memory.recall({ threadId: f.threadId, resourceId: f.resourceId, perPage: 100 });
        assert.deepEqual(after.messages, before.messages);
        const context = await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId });
        assert.deepEqual(context.messages, beforeContext.messages);
        assert.ok(!JSON.stringify(context.messages).includes('PARTIAL_CHECKPOINT_MUST_NOT_COMMIT'));
    });

    test(`${strategy} bounds an oversized active request reference and leaves its full text live`, async (t) => {
        const requests = [];
        const f = await fixture(t, strategy, async (_modelId, options) => {
            requests.push(promptText(options.prompt));

            return { text: 'Earlier output inspected.' };
        });

        await f.seed('Earlier evidence. '.repeat(200));
        const active = f.message('active-request', 'user', `CURRENT_REQUEST_CANARY ${'界'.repeat(5_000)}`, 4);
        await f.memory.saveMessages({ messages: [active] });
        assert.equal(
            await f.memory.compact(f.threadId, f.resourceId, undefined, {
                referenceMessages: [active],
                activeMessageIds: [active.id],
            }),
            true,
        );
        assert.ok(requests.every((prompt) => prompt.includes('CURRENT_REQUEST_CANARY')));
        assert.ok(
            requests.every((prompt) =>
                prompt.includes('Reference truncated; the full request remains in live context.'),
            ),
        );
        const context = await f.memory.getContext({ threadId: f.threadId, resourceId: f.resourceId });
        assert.equal(
            context.messages.find((message) => message.id === 'active-request').content.parts[0].text,
            active.content.parts[0].text,
        );
    });
}

test('summary retains exact tool error text and identity for output-error invocations', async (t) => {
    const requests = [];
    const f = await fixture(t, 'pi', async (_modelId, options) => {
        requests.push(promptText(options.prompt));

        return { text: 'Inspection failed; retry remains unresolved.' };
    });
    const failed = f.message('failed-output', 'assistant', '', 1);
    failed.content.parts = [
        {
            type: 'tool-invocation',
            toolInvocation: {
                state: 'output-error',
                toolCallId: 'inspect-failed',
                toolName: 'inspect',
                args: { path: '/fixture/config.json' },
                errorText: 'EACCES: /fixture/config.json requires local permission',
            },
        },
    ];
    await f.memory.saveMessages({
        messages: [
            f.message('old-user', 'user', 'Inspect the file.', 0),
            failed,
            f.message('new-user', 'user', 'Continue.', 2),
            f.message('new-answer', 'assistant', 'Checking next step.', 3),
        ],
    });
    assert.equal(await f.memory.compact(f.threadId, f.resourceId), true);
    const serialized = requests.join('\n');
    assert.match(serialized, /EACCES: \/fixture\/config.json requires local permission/);
    assert.match(serialized, /inspect-failed/);
    assert.match(serialized, /output-error/);
});

test('an input budget below required summary overhead fails explicitly without changing history', async (t) => {
    let providerCalled = false;
    const f = await fixture(
        t,
        'pi',
        async () => {
            providerCalled = true;

            return { text: 'This request cannot fit.' };
        },
        { budget: 100 },
    );

    await f.seed('Historical evidence.');
    const before = await f.memory.recall({ threadId: f.threadId, resourceId: f.resourceId, perPage: 100 });
    const diagnostics = [];
    f.memory.__setLogger({ debug() {}, info() {}, error() {}, warn: (...args) => diagnostics.push(args) });
    assert.equal(await f.memory.compact(f.threadId, f.resourceId), false);
    assert.equal(providerCalled, false, 'an oversized complete prompt never reaches the provider');
    assert.equal(diagnostics.length, 1);
    assert.match(diagnostics[0][1].error.message, /exceed the input budget/);
    const after = await f.memory.recall({ threadId: f.threadId, resourceId: f.resourceId, perPage: 100 });
    assert.deepEqual(after.messages, before.messages);
    const thread = await f.memory.getThreadById({ threadId: f.threadId, resourceId: f.resourceId });
    assert.equal(thread.metadata?.htpCompactionCheckpoints, undefined);
});

test(
    'summary retries use distinct native runs while the parent registration and tracing remain alive',
    { timeout: 10_000 },
    async (t) => {
        const events = [];
        const observability = new Observability({
            configs: {
                local: {
                    serviceName: 'summary-parent-run-fixture',
                    includeInternalSpans: true,
                    exporters: [
                        { id: 'fixture', name: 'fixture', exportTracingEvent: async (event) => events.push(event) },
                    ],
                },
            },
        });
        let mastra;
        t.after(async () => {
            await mastra?.shutdown();
            await observability.shutdown();
        });
        let workerSteps = 0;
        let summaryCalls = 0;
        let parentContext;
        let contextAfterSummary;
        let compacted;
        const parentRunId = randomUUID();
        const requestContext = new RequestContext();
        const f = await fixture(t, 'pi', async (modelId) => {
            if (modelId === 'summary') {
                summaryCalls++;

                return summaryCalls === 1
                    ? { text: 'TRUNCATED_INTERNAL_SUMMARY', reason: 'length' }
                    : { text: 'Historical work inspected.' };
            }

            workerSteps += 1;

            if (workerSteps === 1) {
                parentContext = mastra.__getRunTracingContext(parentRunId);

                return { call: true };
            }

            return { text: 'Parent completed after compaction.' };
        });

        await f.seed('Older evidence. '.repeat(200));
        requestContext.set(MASTRA_THREAD_ID_KEY, f.threadId);
        requestContext.set(MASTRA_RESOURCE_ID_KEY, f.resourceId);
        const worker = new Agent({
            id: 'summary-parent-worker',
            name: 'Summary parent worker',
            instructions: 'Compact history and continue.',
            durable: { executionEngine: 'evented' },
            model: new ModelRouterLanguageModel('fixture/worker', [f.gateway]),
            tools: {
                compact: createTool({
                    id: 'compact',
                    description: 'Checkpoint historical context.',
                    inputSchema: z.object({}),
                    execute: async () => {
                        compacted = await f.memory.compact(f.threadId, f.resourceId, undefined, {
                            runId: parentRunId,
                            requestContext,
                        });
                        contextAfterSummary = mastra.__getRunTracingContext(parentRunId);

                        return 'Compacted.';
                    },
                }),
            },
        });

        mastra = new Mastra({ agents: { worker }, storage: f.storage, observability });
        f.memory.__registerMastra(mastra);
        const output = await mastra
            .getAgent('worker')
            .stream('Checkpoint then finish.', { runId: parentRunId, maxSteps: 3, requestContext });

        await output.consumeStream();
        assert.equal(await output.text, 'Parent completed after compaction.');
        assert.ok(summaryCalls >= 2, 'native compaction completes after retrying the truncated first segment');
        assert.equal(compacted, true);
        assert.equal(
            requestContext.get(MASTRA_THREAD_ID_KEY),
            f.threadId,
            'internal summary thread never leaks into the parent context',
        );
        assert.equal(requestContext.get(MASTRA_RESOURCE_ID_KEY), f.resourceId);
        assert.ok(parentContext?.currentSpan, 'real parent workflow registered a sampled native tracing context');
        assert.equal(
            contextAfterSummary?.currentSpan,
            parentContext.currentSpan,
            'nested completion preserves the live parent registration',
        );
        await mastra.shutdown();
        await observability.flush();
        const spans = events.map((event) => event.exportedSpan);
        const parent = spans.findLast((span) => span.id === parentContext.currentSpan.id);
        assert.ok(parent?.endTime, 'parent workflow span closes normally');
        const summaries = spans.filter((span) => span.metadata?.operation === 'conversation-compaction');
        assert.ok(summaries.length > 0);
        assert.ok(
            summaries.every((span) => span.traceId === parent.traceId),
            'summary tracing stays linked to the parent trace',
        );
        assert.ok(summaries.every((span) => span.metadata.parentRunId === parentRunId));
        const summaryRuns = [
            ...new Map(summaries.filter((span) => span.type === 'agent_run').map((span) => [span.id, span])).values(),
        ];

        assert.equal(summaryRuns.length, summaryCalls, 'every summary attempt has its own native agent span');
        assert.equal(new Set(summaryRuns.map((span) => span.metadata.runId)).size, summaryCalls);
        assert.ok(
            summaryRuns.every((span) => typeof span.metadata.runId === 'string' && span.metadata.runId !== parentRunId),
            'neither summary attempt reuses the live parent run identity',
        );
    },
);
