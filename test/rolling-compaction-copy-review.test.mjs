import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { ReadableStream } from 'node:stream/web';
import test from 'node:test';
import { MessageList } from '@mastra/core/agent';
import { LibSQLStore } from '@mastra/libsql';
import { RollingMemory } from '../dist/runtime/rolling-compaction.js';

async function fixture(t, strategy, tiedCoveredTimestamps = false) {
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
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, tiedCoveredTimestamps && i < 2 ? 0 : i)),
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

test('copy retains raw history when covered timestamps have no authoritative tie order', async (t) => {
    const f = await fixture(t, 'pi', true);
    const diagnostics = [];
    t.mock.method(f.memory.logger, 'debug', (_message, context) => diagnostics.push(context));
    assert.equal(f.checkpoint.summarizedMessageIds.length, 2);
    const copied = await f.memory.copyThread({ sourceThreadId: f.threadId });
    assert.equal(copied.thread.metadata.htpCompactionCheckpoints, undefined);
    const context = await f.memory.getContext({ threadId: copied.thread.id, resourceId: f.resourceId });
    assert.equal(context.hasObservations, false);
    assert.equal(context.messages.length, f.messages.length);
    assert.deepEqual(diagnostics, [
        {
            strategy: 'pi',
            sourceThreadId: f.threadId,
            threadId: copied.thread.id,
            reason: 'ambiguous covered timestamp order',
        },
    ]);
});

test('a throwing skip diagnostic keeps the raw copied thread usable', async (t) => {
    const f = await fixture(t, 'pi', true);
    // Only the diagnostic sink fails; the copy and its retained rows use libsql.
    t.mock.method(f.memory.logger, 'debug', () => {
        throw new Error('Diagnostic sink unavailable');
    });
    const copied = await f.memory.copyThread({ sourceThreadId: f.threadId });
    assert.equal(copied.thread.metadata.htpCompactionCheckpoints, undefined);
    assert.ok(await f.memory.getThreadById({ threadId: copied.thread.id }));
    const context = await f.memory.getContext({ threadId: copied.thread.id, resourceId: f.resourceId });
    assert.equal(context.hasObservations, false);
    assert.equal(context.messages.length, 4);
    assert.match(JSON.stringify(context.messages), /OLD_CONTEXT_CANARY/);
});

for (const duplicate of [false, true]) {
    test(`copy reads more than 500 covered rows and ${duplicate ? 'rejects cross-batch duplicates' : 'transfers the checkpoint'}`, async (t) => {
        const f = await fixture(t, 'pi');
        await f.memory.deleteMessages(f.messages.map((message) => message.id));
        const messages = Array.from({ length: 503 }, (_, index) => ({
            ...f.messages[index % 2],
            id: `batch-${index}`,
            createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
        }));

        await f.memory.saveMessages({ messages });
        const store = await f.memory.getMemoryStore();
        const stored = await store.listMessages({ threadId: f.threadId, perPage: false });
        const covered = stored.messages.slice(0, 501);
        await f.memory.updateThreadMetadata({
            threadId: f.threadId,
            resourceId: f.resourceId,
            update: () => ({
                htpCompactionCheckpoints: {
                    pi: {
                        ...f.checkpoint,
                        digestVersion: undefined,
                        summarizedMessageIds: covered.map((message) => message.id),
                        boundaryMessageId: 'batch-501',
                        summaryDigest: createHash('sha256').update(JSON.stringify(covered)).digest('hex'),
                    },
                },
            }),
        });
        const bulk = store.listMessagesById.bind(store);
        const reads = [];
        let firstRow;

        // Inject a backend duplicate across batches; all actual rows and the copy
        // still come from libsql. The public bulk API has no ordering contract.
        store.listMessagesById = async (args) => {
            reads.push([...args.messageIds]);
            const result = await bulk(args);
            if (!firstRow) firstRow = result.messages[0];
            else if (duplicate) result.messages.push(firstRow);

            return { messages: result.messages.toReversed() };
        };

        const copied = await f.memory.copyThread({ sourceThreadId: f.threadId });
        store.listMessagesById = bulk;
        assert.deepEqual(
            reads.map((ids) => ids.length),
            [500, 2],
        );
        assert.deepEqual(
            reads.flat(),
            messages.slice(0, 502).map((message) => copied.messageIdMap[message.id]),
        );
        const context = await f.memory.getContext({ threadId: copied.thread.id, resourceId: f.resourceId });
        assert.equal(context.hasObservations, !duplicate);
        assert.equal(context.messages.length, duplicate ? 503 : 2);
        if (duplicate) assert.equal(copied.thread.metadata.htpCompactionCheckpoints, undefined);
        else assert.equal(copied.thread.metadata.htpCompactionCheckpoints.pi.summarizedMessageIds.length, 501);
        const raw = await store.listMessages({ threadId: copied.thread.id, perPage: false });
        assert.equal(raw.messages.length, 503, 'transfer never removes raw history');
    });
}

test('copy transfers codex independently when only the pi checkpoint has tied covered timestamps', async (t) => {
    const f = await fixture(t, 'pi', true);
    const store = await f.memory.getMemoryStore();
    const { messages } = await store.listMessages({ threadId: f.threadId, perPage: false });
    const first = messages.find((message) => message.id === f.checkpoint.summarizedMessageIds[0]);
    await f.memory.updateThreadMetadata({
        threadId: f.threadId,
        resourceId: f.resourceId,
        update: () => ({
            htpCompactionCheckpoints: {
                pi: f.checkpoint,
                codex: {
                    ...f.checkpoint,
                    strategy: 'codex',
                    digestVersion: undefined,
                    summarizedMessageIds: [first.id],
                    boundaryMessageId: f.checkpoint.summarizedMessageIds[1],
                    summaryDigest: createHash('sha256')
                        .update(JSON.stringify([first]))
                        .digest('hex'),
                },
            },
        }),
    });
    const copied = await f.memory.copyThread({ sourceThreadId: f.threadId });
    assert.equal(copied.thread.metadata.htpCompactionCheckpoints.pi, undefined);
    assert.deepEqual(copied.thread.metadata.htpCompactionCheckpoints.codex.summarizedMessageIds, [
        copied.messageIdMap[first.id],
    ]);
    const codex = new RollingMemory(f.storage, [f.gateway], { ...f.config, strategy: 'codex' });
    const context = await codex.getContext({ threadId: copied.thread.id, resourceId: f.resourceId });
    assert.equal(context.hasObservations, true);
    assert.equal(context.messages.length, 3);
    assert.equal((await store.listMessages({ threadId: copied.thread.id, perPage: false })).messages.length, 4);
});

for (const strategy of ['pi', 'codex']) {
    test(`${strategy} checkpoint transfer reads only covered destination rows and the boundary`, async (t) => {
        const f = await fixture(t, strategy);
        const store = await f.memory.getMemoryStore();
        const list = store.listMessages.bind(store);
        const bulk = store.listMessagesById.bind(store);
        const reads = [];
        store.listMessages = async () => assert.fail('copy must not load either full history');

        store.listMessagesById = async (args) => {
            reads.push([...args.messageIds]);
            const result = await bulk(args);

            // The public bulk API does not promise transcript order.
            return { messages: result.messages.toReversed() };
        };

        const copied = await f.memory.copyThread({ sourceThreadId: f.threadId });
        assert.deepEqual(reads, [
            [
                ...f.checkpoint.summarizedMessageIds.map((id) => copied.messageIdMap[id]),
                copied.messageIdMap[f.checkpoint.boundaryMessageId],
            ],
        ]);
        store.listMessages = list;
        store.listMessagesById = bulk;
        const context = await f.memory.getContext({ threadId: copied.thread.id, resourceId: f.resourceId });
        assert.equal(context.hasObservations, true);
        assert.doesNotMatch(JSON.stringify(context.messages), /OLD_CONTEXT_CANARY/);
    });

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

        // Inject an edit at the storage boundary after checkpoint metadata is read and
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

for (const corruption of [
    'missing-map-object',
    'missing-map',
    'duplicate-map',
    'deleted-covered',
    'deleted-boundary',
    'wrong-owner',
    'duplicate-row',
    'reordered-covered',
    'duplicate-covered-id',
    'empty-covered-ids',
    'boundary-overlaps-covered',
]) {
    test(`copy omits the checkpoint for ${corruption}`, async (t) => {
        const f = await fixture(t, 'pi');
        const diagnostics = [];
        t.mock.method(f.memory.logger, 'debug', (_message, context) => diagnostics.push(context));
        const store = await f.memory.getMemoryStore();
        const copy = store.copyThread.bind(store);
        const bulk = store.listMessagesById.bind(store);

        if (['duplicate-covered-id', 'empty-covered-ids', 'boundary-overlaps-covered'].includes(corruption)) {
            const checkpoint = structuredClone(f.checkpoint);
            if (corruption === 'duplicate-covered-id')
                checkpoint.summarizedMessageIds.push(checkpoint.summarizedMessageIds[0]);
            if (corruption === 'empty-covered-ids') checkpoint.summarizedMessageIds = [];
            if (corruption === 'boundary-overlaps-covered')
                checkpoint.boundaryMessageId = checkpoint.summarizedMessageIds[0];
            await f.memory.updateThreadMetadata({
                threadId: f.threadId,
                resourceId: f.resourceId,
                update: () => ({ htpCompactionCheckpoints: { pi: checkpoint } }),
            });
        }

        let copiedIds;

        store.copyThread = async (args) => {
            const result = await copy(args);
            copiedIds = f.checkpoint.summarizedMessageIds.map((id) => result.messageIdMap[id]);
            if (corruption === 'missing-map-object') delete result.messageIdMap;
            if (corruption === 'missing-map') delete result.messageIdMap[f.checkpoint.summarizedMessageIds[0]];
            if (corruption === 'duplicate-map') result.messageIdMap[f.checkpoint.boundaryMessageId] = copiedIds[0];

            if (corruption === 'deleted-covered' || corruption === 'deleted-boundary') {
                await f.memory.deleteMessages([
                    corruption === 'deleted-covered'
                        ? copiedIds[0]
                        : result.messageIdMap[f.checkpoint.boundaryMessageId],
                ]);
            }

            return result;
        };

        store.listMessagesById = async (args) => {
            const result = await bulk(args);
            if (corruption === 'wrong-owner')
                result.messages.find((row) => row.id === copiedIds[0]).threadId = f.threadId;
            if (corruption === 'duplicate-row')
                result.messages.push(result.messages.find((row) => row.id === copiedIds[0]));

            if (corruption === 'reordered-covered') {
                const row = result.messages.find((item) => item.id === copiedIds[0]);
                row.createdAt = new Date('2027-01-01');
            }

            return result;
        };

        const copied = await f.memory.copyThread({ sourceThreadId: f.threadId });
        assert.equal(copied.thread.metadata.htpCompactionCheckpoints, undefined);
        const expectedReasons = {
            'missing-map-object': 'missing message ID map',
            'missing-map': 'incomplete or ambiguous message ID map',
            'duplicate-map': 'incomplete or ambiguous message ID map',
            'deleted-covered': 'missing, duplicate or foreign destination row',
            'deleted-boundary': 'missing, duplicate or foreign destination row',
            'wrong-owner': 'missing, duplicate or foreign destination row',
            'duplicate-row': 'missing, duplicate or foreign destination row',
            'reordered-covered': 'source digest mismatch',
            'duplicate-covered-id': 'incomplete or ambiguous message ID map',
            'empty-covered-ids': 'incomplete or ambiguous message ID map',
            'boundary-overlaps-covered': 'incomplete or ambiguous message ID map',
        };

        assert.deepEqual(diagnostics, [
            {
                strategy: 'pi',
                sourceThreadId: f.threadId,
                threadId: copied.thread.id,
                reason: expectedReasons[corruption],
            },
        ]);
        assert.ok(
            await f.memory.getThreadById({ threadId: copied.thread.id }),
            'invalid checkpoint keeps the raw copy',
        );
    });
}

for (const changed of [false, true]) {
    test(`legacy strict digests ${changed ? 'reject estimator metadata changes' : 'transfer unchanged rows'}`, async (t) => {
        const f = await fixture(t, 'pi');
        const store = await f.memory.getMemoryStore();
        const { messages } = await store.listMessages({ threadId: f.threadId, perPage: false });
        const covered = messages.filter((message) => f.checkpoint.summarizedMessageIds.includes(message.id));
        const legacy = { ...f.checkpoint };
        delete legacy.digestVersion;
        legacy.summaryDigest = createHash('sha256').update(JSON.stringify(covered)).digest('hex');
        await f.memory.updateThreadMetadata({
            threadId: f.threadId,
            resourceId: f.resourceId,
            update: () => ({ htpCompactionCheckpoints: { pi: legacy } }),
        });

        if (changed) {
            const row = covered[0];
            await f.memory.saveMessages({
                messages: [
                    {
                        ...row,
                        content: {
                            ...row.content,
                            metadata: {
                                mastra: { tokenEstimate: { v: 1, source: 'v1:fixture', key: 'fixture', tokens: 1 } },
                            },
                        },
                    },
                ],
            });
        }

        const copied = await f.memory.copyThread({ sourceThreadId: f.threadId });
        assert.equal(Boolean(copied.thread.metadata.htpCompactionCheckpoints), !changed);
        if (!changed) assert.equal(copied.thread.metadata.htpCompactionCheckpoints.pi.digestVersion, 2);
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
        const list = store.listMessagesById.bind(store);

        if (failure === 'read-rejected') {
            store.listMessagesById = async () => {
                throw injected;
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
        store.listMessagesById = list;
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

test('a rejected native copy never removes a pre-existing destination', async (t) => {
    const f = await fixture(t, 'pi');
    const destination = randomUUID();
    await f.memory.createThread({ threadId: destination, resourceId: f.resourceId, metadata: { keep: true } });
    const before = await f.memory.getThreadById({ threadId: destination });
    await assert.rejects(
        f.memory.copyThread({ sourceThreadId: f.threadId, newThreadId: destination }),
        /already exists/,
    );
    assert.deepEqual(await f.memory.getThreadById({ threadId: destination }), before);
});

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
