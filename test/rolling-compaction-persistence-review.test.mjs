import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { MessageList } from '@mastra/core/agent';
import { LibSQLStore } from '@mastra/libsql';
import { RollingMemory } from '../dist/runtime/rolling-compaction.js';

async function fixture(t) {
    const storage = new LibSQLStore({ id: randomUUID(), url: 'file::memory:' });
    await storage.init();
    t.after(() => storage.close());
    const threadId = randomUUID();
    const resourceId = randomUUID();
    const memory = new RollingMemory(storage, [], {
        strategy: 'pi',
        modelId: 'fixture/worker',
        summaryModelId: 'fixture/summary',
        budget: 12000,
        threshold: 11000,
        keepRecentTokens: 0,
    });

    await memory.createThread({ threadId, resourceId });
    const processor = (await memory.getInputProcessors()).find(
        (item) => item.id === 'htp-rolling-compaction-projection',
    );
    const list = new MessageList({ threadId, resourceId, generateMessageId: () => randomUUID() });
    const message = (parts, offset = 0) => ({
        id: randomUUID(),
        threadId,
        resourceId,
        role: 'assistant',
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, offset)),
        content: { format: 2, parts },
    });
    const store = await memory.getMemoryStore();
    const save = store.saveMessages.bind(store);
    const writes = [];

    // Count persisted row IDs while retaining the installed SDK and libsql writes.
    store.saveMessages = async (args) => {
        writes.push(args.messages.map((row) => row.id));

        return save(args);
    };

    const step = (stepNumber) => processor.processInputStep({ messageList: list, stepNumber });
    const stored = async (id) => (await store.listMessagesById({ messageIds: [id] })).messages[0];

    return { list, message, writes, step, stored };
}

const invocation = (state, result) => ({
    type: 'tool-invocation',
    toolInvocation: {
        state,
        toolCallId: 'late-call',
        toolName: 'inspect',
        args: { path: 'source.ts' },
        ...(result === undefined ? {} : { result }),
    },
});

for (const mutation of ['result', 'metadata']) {
    test(`an older sealed response persists a late SDK ${mutation} update without a resave marker`, async (t) => {
        const f = await fixture(t);
        f.list.add([f.message([invocation('call')])], 'response');
        const olderId = f.list.get.response.db()[0].id;
        f.list.markResponseMessageBoundary(olderId);
        f.list.add([f.message([{ type: 'text', text: 'A later completed step.' }], 1)], 'response');
        assert.equal(f.list.get.response.db().length, 2);
        const newerId = f.list.get.response.db()[1].id;
        await f.step(1);
        await f.step(2);
        assert.deepEqual(f.writes, [[olderId, newerId]], 'unchanged rows are acknowledged once');

        if (mutation === 'result') {
            assert.equal(f.list.updateToolInvocation(invocation('result', 'LATE_RESULT_CANARY')), true);
        } else {
            assert.equal(
                f.list.updateMessageMetadataByToolCallId('late-call', { lateNote: 'LATE_METADATA_CANARY' }),
                true,
            );
        }

        assert.deepEqual(f.list.getMessagesToResave(), [], 'SDK mutation methods do not mark existing response rows');
        await f.step(3);
        await f.step(4);
        assert.deepEqual(f.writes, [[olderId, newerId], [olderId]], 'only the changed older row needs another write');
        const row = await f.stored(olderId);
        if (mutation === 'result') assert.equal(row.content.parts[0].toolInvocation.result, 'LATE_RESULT_CANARY');
        else assert.equal(row.content.metadata.lateNote, 'LATE_METADATA_CANARY');
    });
}

test('a later transcript override rewrites an older row while preserving its live raw tool result', async (t) => {
    const f = await fixture(t);
    f.list.add([f.message([invocation('result', 'PRIVATE_RAW_RESULT')])], 'response');
    const olderId = f.list.get.response.db()[0].id;
    f.list.markResponseMessageBoundary(olderId);
    f.list.add([f.message([{ type: 'text', text: 'Later step.' }], 1)], 'response');
    const newerId = f.list.get.response.db()[1].id;
    await f.step(1);
    assert.equal((await f.stored(olderId)).content.parts[0].toolInvocation.result, 'PRIVATE_RAW_RESULT');

    for (const replacement of ['REDACTED_ONCE', 'REDACTED_TWICE']) {
        const updated = {
            ...invocation('result', 'PRIVATE_RAW_RESULT'),
            providerMetadata: {
                mastra: { toolPayloadTransform: { transcript: { 'output-available': { transformed: replacement } } } },
            },
        };

        assert.equal(f.list.updateToolInvocation(updated), true);
        assert.deepEqual(f.list.getMessagesToResave(), []);
        await f.step(2);
        assert.equal((await f.stored(olderId)).content.parts[0].toolInvocation.result, replacement);
        assert.equal(
            f.list.get.response.db().find((row) => row.id === olderId).content.parts[0].toolInvocation.result,
            'PRIVATE_RAW_RESULT',
        );
    }

    await f.step(3);
    assert.deepEqual(f.writes, [[olderId, newerId], [olderId], [olderId]]);
});

test('temporary response splits persist one complete original row and never their transient identity', async (t) => {
    const f = await fixture(t);
    f.list.add(
        [
            f.message([
                { type: 'text', text: 'FIRST_ACCEPTED_STEP' },
                { type: 'step-start' },
                { type: 'text', text: 'SECOND_ACCEPTED_STEP' },
            ]),
        ],
        'response',
    );
    const originalId = f.list.get.response.db()[0].id;
    const split = f.list.splitResponseMessageAtPartOffset(originalId, 1);
    assert.ok(split);
    assert.equal(f.list.get.response.db().length, 2);
    await f.step(1);
    await f.step(2);
    const row = await f.stored(originalId);
    assert.deepEqual(
        row.content.parts.filter((part) => part.type === 'text').map((part) => part.text),
        ['FIRST_ACCEPTED_STEP', 'SECOND_ACCEPTED_STEP'],
    );
    assert.equal(await f.stored(split.currentMessageId), undefined);
    assert.deepEqual(f.writes, [[originalId]]);
    assert.equal(f.list.get.response.db().length, 2, 'persistence coalescing leaves the processor view intact');
});
