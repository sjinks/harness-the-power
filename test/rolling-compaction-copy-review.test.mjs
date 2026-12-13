import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ReadableStream } from 'node:stream/web';
import test from 'node:test';
import { MessageList } from '@mastra/core/agent';
import { LibSQLStore } from '@mastra/libsql';
import { RollingMemory } from '../dist/runtime/rolling-compaction.js';

async function fixture(t, strategy) {
    const storage = new LibSQLStore({ id: randomUUID(), url: 'file::memory:' });
    await storage.init();
    t.after(() => storage.close());
    let summaries = 0;
    // Only the remote summary provider is synthetic; copy, identity maps,
    // checkpoint validation, and persistence use the installed SDK and libsql.
    const gateway = {
        id: 'fixture',
        name: 'Copy fixture',
        handlesModel: (id) => id.startsWith('fixture/'),
        getApiKey: async () => 'fixture',
        fetchProviders: async () => ({}),
        buildUrl: () => undefined,
        resolveLanguageModel: ({ modelId }) => ({
            specificationVersion: 'v2',
            provider: 'fixture',
            modelId,
            supportedUrls: {},
            async doGenerate() {
                throw new Error('Expected streaming');
            },
            async doStream() {
                summaries++;
                return {
                    stream: new ReadableStream({
                        start(controller) {
                            controller.enqueue({ type: 'stream-start', warnings: [] });
                            controller.enqueue({ type: 'text-start', id: 'summary' });
                            controller.enqueue({
                                type: 'text-delta',
                                id: 'summary',
                                delta: 'Approval is still required.',
                            });
                            controller.enqueue({ type: 'text-end', id: 'summary' });
                            controller.enqueue({
                                type: 'finish',
                                finishReason: 'stop',
                                usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
                            });
                            controller.close();
                        },
                    }),
                };
            },
        }),
    };
    const config = {
        strategy,
        modelId: 'fixture/worker',
        summaryModelId: 'fixture/summary',
        budget: 12000,
        threshold: 10000,
        keepRecentTokens: 0,
    };
    const memory = new RollingMemory(storage, [gateway], config);
    const threadId = randomUUID();
    const resourceId = randomUUID();
    await memory.createThread({ threadId, resourceId, metadata: { sourceOnly: true } });
    const messages = ['user', 'assistant', 'user', 'assistant'].map((role, i) => ({
        id: randomUUID(),
        threadId,
        resourceId,
        role,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
        content: {
            format: 2,
            parts: [{ type: 'text', text: i < 2 ? 'OLD_CONTEXT_CANARY '.repeat(30) : 'Recent request.' }],
        },
    }));
    await memory.saveMessages({ messages });
    assert.equal(await memory.compact(threadId, resourceId), true);
    const source = await memory.getThreadById({ threadId });
    const checkpoint = source.metadata.htpCompactionCheckpoints[strategy];
    return { memory, storage, config, gateway, threadId, resourceId, messages, checkpoint, summaries: () => summaries };
}

for (const strategy of ['pi', 'codex']) {
    test(`${strategy} copies and clones preserve checkpoints across new message and resource identities`, async (t) => {
        const f = await fixture(t, strategy);
        const summariesBefore = f.summaries();
        const sourceBefore = await f.memory.getThreadById({ threadId: f.threadId });
        const forkMemory = new RollingMemory(f.storage, [f.gateway], { ...f.config, readOnly: true });
        const copied = await forkMemory.copyThread({
            sourceThreadId: f.threadId,
            resourceId: randomUUID(),
            title: 'Fork',
            metadata: { forkedSubagent: true },
        });
        const cloned = await f.memory.cloneThread({ sourceThreadId: f.threadId, metadata: { destinationOnly: true } });
        for (const result of [copied, cloned]) {
            const context = await f.memory.getContext({
                threadId: result.thread.id,
                resourceId: result.thread.resourceId,
            });
            assert.equal(context.hasObservations, true);
            assert.match(JSON.stringify(context.continuationMessage), /Approval is still required/);
            assert.doesNotMatch(JSON.stringify(context.messages), /OLD_CONTEXT_CANARY/);
            const stored = await (
                await f.memory.getMemoryStore()
            ).listMessages({ threadId: result.thread.id, resourceId: result.thread.resourceId, perPage: false });
            assert.equal(stored.messages.length, f.messages.length);
            assert.match(JSON.stringify(stored.messages), /OLD_CONTEXT_CANARY/);
            assert.equal(result.thread.metadata.sourceOnly, undefined);
            for (const original of f.messages) assert.notEqual(result.messageIdMap[original.id], original.id);
        }
        assert.equal(copied.thread.title, 'Fork');
        assert.equal(copied.thread.metadata.forkedSubagent, true);
        assert.equal(cloned.thread.metadata.destinationOnly, true);
        assert.equal(f.summaries(), summariesBefore);
        assert.deepEqual(await f.memory.getThreadById({ threadId: f.threadId }), sourceBefore);
    });

    test(`${strategy} partial copies omit checkpoints when a covered row or boundary is absent`, async (t) => {
        const f = await fixture(t, strategy);
        for (const excluded of [f.checkpoint.summarizedMessageIds[0], f.checkpoint.boundaryMessageId]) {
            const copied = await f.memory.copyThread({
                sourceThreadId: f.threadId,
                metadata: { keep: true, htpCompactionCheckpoints: { [strategy]: f.checkpoint } },
                options: {
                    messageFilter: {
                        messageIds: f.messages
                            .filter((message) => message.id !== excluded)
                            .map((message) => message.id),
                    },
                },
            });
            assert.equal(copied.thread.metadata.htpCompactionCheckpoints, undefined);
            assert.equal(copied.thread.metadata.keep, true);
            const context = await f.memory.getContext({
                threadId: copied.thread.id,
                resourceId: copied.thread.resourceId,
            });
            assert.equal(context.hasObservations, false);
            assert.equal(context.messages.length, f.messages.length - 1);
        }
    });

    test(`${strategy} copying an edited source does not revive a stale checkpoint`, async (t) => {
        const f = await fixture(t, strategy);
        const original = f.messages.find((message) => message.id === f.checkpoint.summarizedMessageIds[0]);
        await f.memory.saveMessages({
            messages: [
                { ...original, content: { format: 2, parts: [{ type: 'text', text: 'EDITED_SOURCE_CANARY' }] } },
            ],
        });
        const copied = await f.memory.copyThread({ sourceThreadId: f.threadId });
        assert.equal(copied.thread.metadata.htpCompactionCheckpoints, undefined);
        const context = await f.memory.getContext({ threadId: copied.thread.id, resourceId: copied.thread.resourceId });
        assert.equal(context.hasObservations, false);
        assert.match(JSON.stringify(context.messages), /EDITED_SOURCE_CANARY/);
    });

    test(`${strategy} an edit racing the physical copy cannot acquire a valid stale summary`, async (t) => {
        const f = await fixture(t, strategy);
        const store = await f.memory.getMemoryStore();
        const copyThread = store.copyThread.bind(store);
        // Inject an edit at the storage boundary after source validation and
        // before the actual copy; the copy itself still runs through libsql.
        store.copyThread = async (args) => {
            const original = f.messages.find((message) => message.id === f.checkpoint.summarizedMessageIds[0]);
            await f.memory.saveMessages({
                messages: [
                    { ...original, content: { format: 2, parts: [{ type: 'text', text: 'RACING_EDIT_CANARY' }] } },
                ],
            });
            return copyThread(args);
        };
        const copied = await f.memory.copyThread({ sourceThreadId: f.threadId });
        assert.equal(copied.thread.metadata.htpCompactionCheckpoints, undefined);
        const context = await f.memory.getContext({ threadId: copied.thread.id, resourceId: copied.thread.resourceId });
        assert.equal(context.hasObservations, false);
        assert.match(JSON.stringify(context.messages), /RACING_EDIT_CANARY/);
    });
}

test('projection reads one fresh history snapshot and restores an externally edited covered row', async (t) => {
    const f = await fixture(t, 'pi');
    const store = await f.memory.getMemoryStore();
    const listMessages = store.listMessages.bind(store);
    let reads = 0;
    store.listMessages = async (...args) => {
        reads++;
        return listMessages(...args);
    };
    const processor = (await f.memory.getInputProcessors()).find(
        (item) => item.id === 'htp-rolling-compaction-projection',
    );
    const messageList = new MessageList();
    messageList.add(f.messages, 'memory');
    await processor.processInput({ messages: messageList.get.all.db(), messageList });
    assert.equal(reads, 1, 'a projection below threshold loads history once');
    assert.doesNotMatch(JSON.stringify(messageList.get.all.db()), /OLD_CONTEXT_CANARY/);
    const original = f.messages.find((message) => message.id === f.checkpoint.summarizedMessageIds[0]);
    await f.memory.saveMessages({
        messages: [{ ...original, content: { format: 2, parts: [{ type: 'text', text: 'EXTERNAL_EDIT_CANARY' }] } }],
    });
    await processor.processInputStep({ messageList, stepNumber: 0 });
    assert.match(JSON.stringify(messageList.get.all.db()), /EXTERNAL_EDIT_CANARY/);
    assert.equal(
        messageList.get.all.db().some((message) => message.content.metadata?.htpCompactionCheckpoint),
        false,
    );
});

for (const failure of ['write-rejected', 'write-missing', 'read-rejected']) {
    test(`copy checkpoint ${failure} removes the destination and permits retry with its specified ID`, async (t) => {
        const f = await fixture(t, 'pi');
        const store = await f.memory.getMemoryStore();
        const destination = randomUUID();
        const injected = new Error(`Injected ${failure}`);
        const update = f.memory.updateThreadMetadata.bind(f.memory);
        const list = store.listMessages.bind(store);
        if (failure === 'read-rejected') {
            store.listMessages = async (args) => {
                if (args.threadId === destination) throw injected;
                return list(args);
            };
        } else {
            f.memory.updateThreadMetadata = async (args) => {
                if (args.threadId !== destination) return update(args);
                if (failure === 'write-rejected') throw injected;
                return null;
            };
        }
        await assert.rejects(
            f.memory.copyThread({ sourceThreadId: f.threadId, newThreadId: destination }),
            failure === 'write-missing' ? /could not retain its compaction checkpoint/ : (error) => error === injected,
        );
        store.listMessages = list;
        f.memory.updateThreadMetadata = update;
        assert.equal(await store.getThreadById({ threadId: destination }), null);
        assert.equal((await store.listMessages({ threadId: destination, perPage: false })).messages.length, 0);
        const retried = await f.memory.copyThread({ sourceThreadId: f.threadId, newThreadId: destination });
        assert.equal(retried.thread.id, destination);
        assert.equal(
            (await f.memory.getContext({ threadId: destination, resourceId: f.resourceId })).hasObservations,
            true,
        );
    });
}

test('copy cleanup failure preserves both transfer and cleanup errors', async (t) => {
    const f = await fixture(t, 'pi');
    const destination = randomUUID();
    const original = new Error('Injected checkpoint write failure');
    const cleanup = new Error('Injected cleanup failure');
    const remove = f.memory.deleteThread.bind(f.memory);
    f.memory.updateThreadMetadata = async () => {
        throw original;
    };
    f.memory.deleteThread = async () => {
        throw cleanup;
    };
    await assert.rejects(f.memory.copyThread({ sourceThreadId: f.threadId, newThreadId: destination }), (error) => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.cause, cleanup);
        assert.deepEqual(error.errors, [original, cleanup]);
        return true;
    });
    await remove(destination);
});

test('incremental persistence writes a sealed row once and rewrites an observably changed row', async (t) => {
    const f = await fixture(t, 'pi');
    const store = await f.memory.getMemoryStore();
    const saveMessages = store.saveMessages.bind(store);
    const writes = [];
    store.saveMessages = async (args) => {
        writes.push(args.messages.map((message) => message.id));
        return saveMessages(args);
    };
    const processor = (await f.memory.getInputProcessors()).find(
        (item) => item.id === 'htp-rolling-compaction-projection',
    );
    const response = {
        ...f.messages.at(-1),
        id: randomUUID(),
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 1)),
        content: { format: 2, parts: [{ type: 'text', text: 'SEALED_ROW' }] },
    };
    const messageList = new MessageList({ generateMessageId: () => response.id });
    messageList.add(f.messages, 'memory');
    messageList.add([response], 'response');
    const sealedId = messageList.get.response.db()[0].id;
    await processor.processInputStep({ messageList, stepNumber: 1 });
    await processor.processInputStep({ messageList, stepNumber: 2 });
    assert.deepEqual(writes, [[sealedId]], 'unchanged sealed rows are not written again');
    messageList.removeByIds([sealedId]);
    messageList.add(
        [{ ...response, id: sealedId, content: { format: 2, parts: [{ type: 'text', text: 'UPDATED_SEALED_ROW' }] } }],
        'response',
    );
    await processor.processInputStep({ messageList, stepNumber: 3 });
    assert.deepEqual(writes, [[sealedId], [sealedId]], 'a changed row is acknowledged by a new write');
    const stored = await store.listMessagesById({ messageIds: [sealedId] });
    assert.match(JSON.stringify(stored.messages), /UPDATED_SEALED_ROW/);
});

test('a rejected incremental write remains eligible for retry until storage acknowledges it', async (t) => {
    const f = await fixture(t, 'pi');
    const store = await f.memory.getMemoryStore();
    const saveMessages = store.saveMessages.bind(store);
    const rejected = new Error('Injected one-time persistence rejection');
    let attempts = 0;
    store.saveMessages = async (args) => {
        attempts++;
        if (attempts === 1) throw rejected;
        return saveMessages(args);
    };
    const processor = (await f.memory.getInputProcessors()).find(
        (item) => item.id === 'htp-rolling-compaction-projection',
    );
    const messageList = new MessageList();
    messageList.add(f.messages, 'memory');
    messageList.add(
        [
            {
                ...f.messages.at(-1),
                id: randomUUID(),
                createdAt: new Date(Date.UTC(2026, 0, 1, 0, 1)),
                content: { format: 2, parts: [{ type: 'text', text: 'RETRIED_ROW_CANARY' }] },
            },
        ],
        'response',
    );
    const sealedId = messageList.get.response.db()[0].id;
    await assert.rejects(processor.processInputStep({ messageList, stepNumber: 1 }), (error) => error === rejected);
    await processor.processInputStep({ messageList, stepNumber: 1 });
    await processor.processInputStep({ messageList, stepNumber: 2 });
    assert.equal(attempts, 2, 'retry succeeds once; the acknowledged unchanged row is then skipped');
    const stored = await store.listMessagesById({ messageIds: [sealedId] });
    assert.match(JSON.stringify(stored.messages), /RETRIED_ROW_CANARY/);
});
