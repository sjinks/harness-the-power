import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MASTRA_RESOURCE_ID_KEY, MASTRA_THREAD_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { Memory } from '@mastra/memory';
import { createCodeModeTools } from '../dist/runtime/code-mode.js';
import { RuntimeStorage } from '../dist/runtime/storage.js';

const resultId = (index) => `2af829a5-2348-4c91-aacd-${String(index).padStart(12, '0')}`;
const outcome = (index, text = `Result ${index} `.repeat(1200)) => ({
    success: true,
    resultId: resultId(index),
    result: text,
});
const message = (result, threadId, resourceId) => ({
    id: `message-${result.resultId}`,
    threadId,
    resourceId,
    role: 'assistant',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    content: {
        format: 2,
        parts: [
            {
                type: 'tool-invocation',
                toolInvocation: {
                    state: 'result',
                    toolName: 'execute_typescript',
                    toolCallId: `call-${result.resultId}`,
                    args: { code: 'fixture' },
                    result,
                },
            },
        ],
    },
});
const scoped = (threadId, resourceId) =>
    new RequestContext([
        [MASTRA_THREAD_ID_KEY, threadId],
        [MASTRA_RESOURCE_ID_KEY, resourceId],
    ]);
const context = (requestContext, messages = [], abortSignal) => ({
    requestContext,
    getMessages: () => messages,
    abortSignal,
});
const read = (tool, result, ctx, offset = 0) => tool.execute({ resultId: result.resultId, offset }, ctx);

async function makeTool(storage) {
    const code = createCodeModeTools({
        plainTools: async () => ({}),
        hooks: { nestedTools: (tools) => tools },
        storage,
    });
    const tool = code.toolFor(undefined);
    assert.equal(await code.prepare(), true);

    return tool;
}

function assertPage(response, serialized, offset = 0) {
    assert.equal(response.success, true);
    const { page } = response;
    assert.equal(page.offset, offset);
    assert.equal(page.totalCharacters, serialized.length);
    assert.equal(page.text, serialized.slice(offset, offset + page.text.length));
    const available = Math.min(6000, serialized.length - offset);

    if (page.text.length !== available) {
        assert.equal(page.text.length, available - 1);
        assert.match(
            serialized.slice(offset + page.text.length, offset + page.text.length + 2),
            /^[\uD800-\uDBFF][\uDC00-\uDFFF]$/,
        );
    }

    assert.equal(
        page.nextOffset,
        offset + page.text.length < serialized.length ? offset + page.text.length : undefined,
    );
    if (page.nextOffset !== undefined) assert.doesNotMatch(page.text, /[\uD800-\uDBFF]$/);
}

function countSerializations(t, ids) {
    const counts = new Map();
    const stringify = JSON.stringify;
    // Count complete outcome serialization at the real JSON boundary, not page
    // responses, tool arguments, fixture setup or elapsed wall-clock time.
    t.mock.method(JSON, 'stringify', (...args) => {
        const value = args[0];
        if (ids.includes(value?.resultId) && !value.page)
            counts.set(value.resultId, (counts.get(value.resultId) ?? 0) + 1);

        return stringify(...args);
    });

    return counts;
}

test('sequential pages serialize once and avoid repeating native persisted loads after compaction', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'htp-code-cache-'));
    const storage = new RuntimeStorage({ id: 'code-cache-fixture', path: join(directory, 'history.db') });
    await storage.init();
    t.after(async () => {
        await storage.close();
        await rm(directory, { recursive: true, force: true });
    });
    const memoryApi = new Memory({ storage });
    await memoryApi.createThread({ threadId: 'origin', resourceId: 'workspace' });
    const memory = await storage.getStore('memory');
    const active = outcome(1, 'Live result '.repeat(2000));
    const persisted = {
        ...outcome(2, 'Persisted result '.repeat(1200)),
        success: false,
        error: { message: 'Preserve the failure' },
    };
    const activeMessage = message(active, 'origin', 'workspace');
    await memory.saveMessages({ messages: [activeMessage, message(persisted, 'origin', 'workspace')] });
    const tool = await makeTool(storage);
    const serialized = new Map([active, persisted].map((value) => [value.resultId, JSON.stringify(value)]));
    const listMessages = memory.listMessages.bind(memory);
    let loads = 0;
    t.mock.method(memory, 'listMessages', (...args) => {
        loads++;

        return listMessages(...args);
    });
    const serializations = countSerializations(t, [active.resultId, persisted.resultId]);
    const operations = [];

    for (const result of [active, persisted]) {
        const previousLoads = loads;
        const expected = serialized.get(result.resultId);
        const pages = [];
        let offset = 0;

        while (offset < expected.length) {
            // The first result initially appears in live messages, but subsequent
            // requests have only durable history; the second is already compacted.
            const response = await read(
                tool,
                result,
                context(scoped('origin', 'workspace'), result === active && offset === 0 ? [activeMessage] : []),
                offset,
            );

            assertPage(response, expected, offset);
            pages.push(response.page.text);
            offset += response.page.text.length;
        }

        assert.deepEqual(JSON.parse(pages.join('')), result);
        const counts = { serializations: serializations.get(result.resultId), loads: loads - previousLoads };
        operations.push(counts);
        t.diagnostic(
            `${result === active ? 'Live then compacted' : 'Cold persisted'}: ${counts.serializations} full serializations, ${counts.loads} durable page loads.`,
        );
    }

    assert.deepEqual(
        operations,
        [
            { serializations: 1, loads: 0 },
            { serializations: 1, loads: 1 },
        ],
        'Each complete result must be serialized once, and only a cold persisted result should load conversation history.',
    );
});

// Keep the storage boundary deterministic for capacity, isolation and failure
// cases. Actual durable reconstruction is covered separately above using LibSQL.
function storageFixture(messages = [], list = undefined) {
    const reads = [];
    const memory = {
        getThreadById: async ({ threadId, resourceId }) => ({ id: threadId, resourceId }),
        listMessages: async (request) => {
            reads.push(request);
            if (list) return list(request);

            return {
                messages: messages.filter(
                    (entry) => entry.threadId === request.threadId && entry.resourceId === request.resourceId,
                ),
                hasMore: false,
            };
        },
    };

    return { storage: { getStore: async (name) => (name === 'memory' ? memory : undefined) }, reads };
}

function assertUnavailable(response) {
    assert.equal(response.success, false);
    assert.match(response.error.message, /not available/);
    assert.equal(response.page, undefined);
}

test('cached scoped results remain isolated by thread, resource and tool-factory instance', async () => {
    const fixture = storageFixture();
    const tool = await makeTool(fixture.storage);
    const a = outcome(10, 'Thread A '.repeat(1200));
    const b = { ...a, result: 'Thread B '.repeat(1200) };
    const c = { ...a, result: 'Workspace C '.repeat(1200) };
    const scopedPage = (value, thread, resource, live = false) =>
        read(tool, value, context(scoped(thread, resource), live ? [message(value, thread, resource)] : []));

    assertPage(await scopedPage(a, 'thread-a', 'workspace-a', true), JSON.stringify(a));
    assertUnavailable(await scopedPage(a, 'thread-b', 'workspace-a'));
    assertUnavailable(await scopedPage(a, 'thread-a', 'workspace-b'));
    assertPage(await scopedPage(b, 'thread-b', 'workspace-a', true), JSON.stringify(b));
    assertPage(await scopedPage(c, 'thread-a', 'workspace-b', true), JSON.stringify(c));
    assertPage(await scopedPage(a, 'thread-a', 'workspace-a'), JSON.stringify(a));
    assertPage(await scopedPage(b, 'thread-b', 'workspace-a'), JSON.stringify(b));
    assertPage(await scopedPage(c, 'thread-a', 'workspace-b'), JSON.stringify(c));
    assertUnavailable(await read(tool, a, context(undefined)));
    assertUnavailable(await read(tool, a, context(new RequestContext([[MASTRA_THREAD_ID_KEY, 'thread-a']]))));
    assertUnavailable(await read(tool, a, context(new RequestContext([[MASTRA_RESOURCE_ID_KEY, 'workspace-a']]))));
    const anotherTool = await makeTool(fixture.storage);
    assertUnavailable(await read(anotherTool, a, context(scoped('thread-a', 'workspace-a'))));
});

test('memoryless result caches are specific to a RequestContext; absent context permits only live reads', async () => {
    const fixture = storageFixture();
    const tool = await makeTool(fixture.storage);
    const runA = new RequestContext();
    const runB = new RequestContext();
    const a = outcome(11, 'Run A '.repeat(1500));
    const b = { ...a, result: 'Run B '.repeat(1500) };
    assertPage(await read(tool, a, context(runA, [message(a)])), JSON.stringify(a));
    assertPage(await read(tool, a, context(runA), 6000), JSON.stringify(a), 6000);
    assertUnavailable(await read(tool, a, context(runB)));
    assertPage(await read(tool, b, context(runB, [message(b)])), JSON.stringify(b));
    assertPage(await read(tool, b, context(runB), 6000), JSON.stringify(b), 6000);
    assertPage(await read(tool, a, context(runA), 6000), JSON.stringify(a), 6000);
    assertUnavailable(await read(tool, a, context(undefined)));
    assertPage(await read(tool, a, context(undefined, [message(a)])), JSON.stringify(a));
    assertUnavailable(await read(tool, a, context(undefined)));

    for (const partial of [
        new RequestContext([[MASTRA_THREAD_ID_KEY, 'thread-a']]),
        new RequestContext([[MASTRA_RESOURCE_ID_KEY, 'workspace-a']]),
    ]) {
        assertPage(await read(tool, a, context(partial, [message(a)])), JSON.stringify(a));
        assertUnavailable(await read(tool, a, context(partial)));
    }

    assert.equal(fixture.reads.length, 0, 'No memoryless read may query durable conversation history.');
});

test('a warm cached page is unavailable after cancellation and remains available to a later active call', async () => {
    const fixture = storageFixture();
    const tool = await makeTool(fixture.storage);
    const value = outcome(12);
    const requestContext = scoped('origin', 'workspace');
    const serialized = JSON.stringify(value);
    assertPage(await read(tool, value, context(requestContext, [message(value, 'origin', 'workspace')])), serialized);
    const cancelled = new AbortController();
    cancelled.abort();
    assertUnavailable(await read(tool, value, context(requestContext, [], cancelled.signal), 6000));
    assertPage(await read(tool, value, context(requestContext), 6000), serialized, 6000);
    assert.equal(fixture.reads.length, 0);
});

test('the 17th cached result evicts the least recently read entry, not the first inserted entry', async () => {
    const values = Array.from({ length: 17 }, (_, index) => outcome(100 + index));
    // Both durable and memoryless entries consume the same factory budget.
    const memoryless = (index) => index >= 2 && index < 16;
    const messages = values.map((value, index) =>
        memoryless(index) ? message(value) : message(value, 'origin', 'workspace'),
    );
    const fixture = storageFixture(messages);
    const tool = await makeTool(fixture.storage);
    const requestContext = scoped('origin', 'workspace');
    const requestContexts = values.map((_, index) => (memoryless(index) ? new RequestContext() : requestContext));
    const page = (index, live = false) =>
        read(tool, values[index], context(requestContexts[index], live ? [messages[index]] : []));

    for (let index = 0; index < 16; index++) assertPage(await page(index, true), JSON.stringify(values[index]));
    assertPage(await page(0), JSON.stringify(values[0]));
    assertPage(await page(16, true), JSON.stringify(values[16]));
    assertPage(await page(0), JSON.stringify(values[0]));
    assert.equal(fixture.reads.length, 0, 'The first result was recently read and must stay cached.');
    assertPage(await page(1), JSON.stringify(values[1]));
    assert.equal(fixture.reads.length, 1, 'The least recently read entry must fall back to durable history.');
    assertPage(await page(1), JSON.stringify(values[1]));
    assert.equal(fixture.reads.length, 1, 'Fallback re-populates the cache.');
    assertUnavailable(await page(2));
    assert.equal(fixture.reads.length, 1, 'An evicted memoryless entry has no durable fallback.');
    assertPage(await page(2, true), JSON.stringify(values[2]));
    assertPage(await page(2), JSON.stringify(values[2]));
    assertUnavailable(await page(3));
});

const CHARACTER_BUDGET = 4 * 1024 * 1024;

test('the character budget is measured in UTF-16 and evicts the least recently read result', async () => {
    const values = Array.from({ length: 3 }, (_, index) =>
        outcome(200 + index, `Result ${index} ${'😀'.repeat(750_000)}`),
    );
    const serialized = values.map((value) => JSON.stringify(value));
    assert.ok(serialized[0].length + serialized[1].length < CHARACTER_BUDGET);
    assert.ok(Buffer.byteLength(serialized[0]) + Buffer.byteLength(serialized[1]) > CHARACTER_BUDGET);
    assert.ok(serialized.reduce((sum, value) => sum + value.length, 0) > CHARACTER_BUDGET);
    const messages = values.map((value, index) =>
        index === 0 ? message(value) : message(value, 'origin', 'workspace'),
    );
    const fixture = storageFixture(messages);
    const tool = await makeTool(fixture.storage);
    const requestContext = scoped('origin', 'workspace');
    const memorylessContext = new RequestContext();
    const page = (index, live = false) =>
        read(
            tool,
            values[index],
            context(index === 0 ? memorylessContext : requestContext, live ? [messages[index]] : []),
        );

    assertPage(await page(0, true), serialized[0]);
    assertPage(await page(1, true), serialized[1]);
    assertPage(await page(1), serialized[1]);
    assertPage(await page(0), serialized[0]);
    assert.equal(
        fixture.reads.length,
        0,
        'Both UTF-16 results fit even though their encoded bytes exceed the character budget.',
    );
    assertPage(await page(2, true), serialized[2]);
    assertPage(await page(0), serialized[0]);
    assert.equal(fixture.reads.length, 0);
    assertPage(await page(1), serialized[1]);
    assert.equal(
        fixture.reads.length,
        1,
        'The oldest result was evicted by the character budget, not the entry budget.',
    );
});

test('oversized results bypass the cache without evicting smaller entries; exactly-at-budget results fit', async () => {
    const sized = (index, length) => outcome(index, 'x'.repeat(length - JSON.stringify(outcome(index, '')).length));
    const small = outcome(300);
    const atLimit = sized(301, CHARACTER_BUDGET);
    const oversized = sized(302, CHARACTER_BUDGET + 1);
    const expected = [small, atLimit, oversized].map((value) => JSON.stringify(value));
    assert.equal(expected[1].length, CHARACTER_BUDGET);
    assert.equal(expected[2].length, CHARACTER_BUDGET + 1);
    const messages = [small, atLimit, oversized].map((value) => message(value, 'origin', 'workspace'));
    const fixture = storageFixture(messages);
    const tool = await makeTool(fixture.storage);
    const requestContext = scoped('origin', 'workspace');
    assertPage(await read(tool, small, context(requestContext, [messages[0]])), expected[0]);
    assertPage(await read(tool, oversized, context(requestContext)), expected[2]);
    assertPage(await read(tool, oversized, context(requestContext), 6000), expected[2], 6000);
    assert.equal(fixture.reads.length, 2, 'Each oversized page falls back to durable history.');
    assertPage(await read(tool, small, context(requestContext)), expected[0]);
    assert.equal(fixture.reads.length, 2, 'Bypassing an oversized cache miss must not evict a smaller entry.');
    assertPage(await read(tool, atLimit, context(requestContext)), expected[1]);
    assertPage(await read(tool, atLimit, context(requestContext), 6000), expected[1], 6000);
    assert.equal(fixture.reads.length, 3, 'The character limit is inclusive.');
    assertPage(await read(tool, small, context(requestContext)), expected[0]);
    assert.equal(fixture.reads.length, 4, 'An exactly-at-limit result uses the entire budget.');
});

test('missing and failed durable lookups are not cached and a later retry succeeds', async () => {
    const value = outcome(400);
    let attempts = 0;
    const fixture = storageFixture([], () => {
        attempts++;
        if (attempts === 1) return { messages: [], hasMore: false };
        if (attempts === 2) throw new Error('Temporary history read failure');

        return { messages: [message(value, 'origin', 'workspace')], hasMore: false };
    });
    const tool = await makeTool(fixture.storage);
    const requestContext = scoped('origin', 'workspace');
    assertUnavailable(await read(tool, value, context(requestContext)));
    await assert.rejects(read(tool, value, context(requestContext)), /Temporary history read failure/);
    assertPage(await read(tool, value, context(requestContext)), JSON.stringify(value));
    assertPage(await read(tool, value, context(requestContext), 6000), JSON.stringify(value), 6000);
    assert.equal(attempts, 3, 'Only the successful lookup is reused.');
});

test(
    'concurrent cold loads recheck cached serialization when their durable I/O completes',
    { timeout: 5000 },
    async (t) => {
        const value = outcome(500);
        const serialized = JSON.stringify(value);
        const completions = [Promise.withResolvers(), Promise.withResolvers()];
        const started = [Promise.withResolvers(), Promise.withResolvers()];
        let requests = 0;
        const fixture = storageFixture([], () => {
            const index = requests++;
            started[index].resolve();

            return completions[index].promise;
        });
        const tool = await makeTool(fixture.storage);
        const serializations = countSerializations(t, [value.resultId]);
        const requestContext = scoped('origin', 'workspace');
        const first = read(tool, value, context(requestContext));
        await started[0].promise;
        const second = read(tool, value, context(requestContext), 6000);
        await started[1].promise;
        const loaded = { messages: [message(value, 'origin', 'workspace')], hasMore: false };
        completions[0].resolve(loaded);
        assertPage(await first, serialized);
        completions[1].resolve(loaded);
        assertPage(await second, serialized, 6000);
        assert.equal(requests, 2, 'The two independent cold loads both reach storage.');
        assert.equal(
            serializations.get(value.resultId),
            1,
            'The second load may reuse serialization completed during its I/O.',
        );
    },
);

test('cancellation during durable I/O prevents returning a newly warmed cached page', { timeout: 5000 }, async () => {
    const value = outcome(501);
    const serialized = JSON.stringify(value);
    const started = Promise.withResolvers();
    const completion = Promise.withResolvers();
    const entry = message(value, 'origin', 'workspace');
    const fixture = storageFixture([], () => {
        started.resolve();

        return completion.promise;
    });
    const tool = await makeTool(fixture.storage);
    const requestContext = scoped('origin', 'workspace');
    const cancelled = new AbortController();
    const cold = read(tool, value, context(requestContext, [], cancelled.signal), 6000);
    await started.promise;
    assertPage(await read(tool, value, context(requestContext, [entry])), serialized);
    cancelled.abort();
    completion.resolve({ messages: [entry], hasMore: false });
    assertUnavailable(await cold);
    assertPage(await read(tool, value, context(requestContext), 6000), serialized, 6000);
    assert.equal(fixture.reads.length, 1);
});
