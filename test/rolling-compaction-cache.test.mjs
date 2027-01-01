import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { ReadableStream } from 'node:stream/web';
import test from 'node:test';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { RollingMemory } from '../dist/runtime/rolling-compaction.js';

const image =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADUlEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
const text = (value) => ({ type: 'text', text: value });

async function fixture(t, strategy, part = text('Earlier result.')) {
    const storage = new LibSQLStore({ id: randomUUID(), url: 'file::memory:' });
    t.after(() => storage.close());
    const gateway = {
        id: 'fixture',
        name: 'Digest fixture',
        handlesModel: (id) => id.startsWith('fixture/'),
        getApiKey: async () => 'fixture',
        fetchProviders: async () => ({}),
        buildUrl: () => undefined,
        resolveLanguageModel: () => ({
            specificationVersion: 'v2',
            provider: 'fixture',
            modelId: 'summary',
            supportedUrls: {},
            async doGenerate() {
                throw new Error('Expected streaming summary');
            },
            async doStream() {
                return {
                    stream: new ReadableStream({
                        start(controller) {
                            controller.enqueue({ type: 'stream-start', warnings: [] });
                            controller.enqueue({ type: 'text-start', id: 'summary' });
                            controller.enqueue({
                                type: 'text-delta',
                                id: 'summary',
                                delta: 'Earlier work and requirements retained.',
                            });
                            controller.enqueue({ type: 'text-end', id: 'summary' });
                            controller.enqueue({
                                type: 'finish',
                                finishReason: 'stop',
                                usage: { inputTokens: 10, outputTokens: 8, totalTokens: 18 },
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
    const threadId = randomUUID(),
        resourceId = randomUUID();

    await memory.createThread({ threadId, resourceId });
    const message = (id, role, parts, second) => ({
        id,
        role,
        threadId,
        resourceId,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, second)),
        content: { format: 2, parts },
    });

    await memory.saveMessages({
        messages: [
            message('old-request', 'user', [text('Inspect the attachment and retain its requirements.')], 0),
            message('old-result', 'assistant', [part], 1),
            message('tail-request', 'user', [text('Continue the task.')], 2),
            message('tail-result', 'assistant', [text('Latest visible result.')], 3),
        ],
    });
    const recall = async () => (await memory.recall({ threadId, resourceId, perPage: 100 })).messages;
    const checkpoint = async () =>
        (await memory.getThreadById({ threadId, resourceId })).metadata.htpCompactionCheckpoints[strategy];
    const contextIds = async (target = memory) =>
        (await target.getContext({ threadId, resourceId })).messages.map((m) => m.id);

    return { storage, gateway, config, memory, threadId, resourceId, message, recall, checkpoint, contextIds };
}

for (const strategy of ['pi', 'codex']) {
    for (const type of ['image', 'file']) {
        for (const switched of [false, true]) {
            test(`${strategy} compacts unchanged ${type} history ${switched ? 'after a model switch' : 'without an estimator cache'}`, async (t) => {
                const part =
                    type === 'image'
                        ? { type: 'image', image, mimeType: 'image/png' }
                        : {
                              type: 'file',
                              data: 'data:application/pdf;base64,JVBERi0xLjQK',
                              mimeType: 'application/pdf',
                              filename: 'requirements.pdf',
                          };
                const f = await fixture(t, strategy, part);

                if (switched) {
                    const oldRows = await f.recall();
                    f.memory.countMessages(oldRows, 'fixture/previous-worker');
                    const attachment = oldRows.find((row) => row.id === 'old-result').content.parts[0];
                    const estimate = attachment.providerMetadata?.mastra?.tokenEstimate;
                    assert.match(
                        estimate?.source ?? '',
                        /^v[89]:tokenx$/u,
                        'the SDK caches an estimate for the attachment',
                    );
                    await f.memory.saveMessages({ messages: oldRows });
                }

                assert.equal(await f.memory.compact(f.threadId, f.resourceId), true);
                assert.equal((await f.checkpoint()).digestVersion, 2);
                const reloaded = new RollingMemory(f.storage, [f.gateway], {
                    ...f.config,
                    modelId: 'fixture/next-worker',
                });

                assert(
                    !(await f.contextIds(reloaded)).includes('old-result'),
                    'the saved checkpoint remains valid after reload/model switch',
                );
                const storedRow = (await f.recall()).find((m) => m.id === 'old-result');
                const storedPart = storedRow.content.parts[0];
                assert.equal(
                    storedPart[type === 'image' ? 'image' : 'data'],
                    part[type === 'image' ? 'image' : 'data'],
                );
                storedPart[type === 'image' ? 'image' : 'data'] += 'CHANGED_ATTACHMENT_PAYLOAD';
                await f.memory.saveMessages({ messages: [storedRow] });
                assert(
                    (await f.contextIds(reloaded)).includes('old-result'),
                    'a real attachment edit invalidates the checkpoint',
                );
            });
        }
    }

    test(`${strategy} ignores only derived cache updates and invalidates meaningful metadata edits`, async (t) => {
        const client = { v: 0, source: 'client', key: 'client', tokens: 50 };
        const f = await fixture(t, strategy, {
            type: 'file',
            data: 'data:application/pdf;base64,JVBERg==',
            mimeType: 'application/pdf',
            providerMetadata: { mastra: { tokenEstimate: client }, caller: 'keep' },
        });

        assert.equal(await f.memory.compact(f.threadId, f.resourceId), true);
        let rows = await f.recall();
        let row = rows.find((m) => m.id === 'old-result');
        row.content.parts[0].providerMetadata.mastra.tokenEstimate = {
            client,
            derived: { v: 8, source: 'v8:tokenx', key: 'derived', tokens: 80 },
        };
        row.content.metadata = { mastra: { tokenEstimate: { v: 8, source: 'v8:tokenx', key: 'message', tokens: 90 } } };
        await f.memory.saveMessages({ messages: [row] });
        assert(
            !(await f.contextIds()).includes('old-result'),
            'cache-only updates preserve the projection including single-to-map conversion',
        );
        row.content.parts[0].providerMetadata.mastra.tokenEstimate.client.tokens = 75;
        await f.memory.saveMessages({ messages: [row] });
        assert((await f.contextIds()).includes('old-result'), 'caller-supplied estimates remain meaningful');
        row.content.parts[0].providerMetadata.mastra.tokenEstimate.client.tokens = 50;
        row.content.metadata.application = { tokenEstimate: 'BUSINESS_VALUE' };
        await f.memory.saveMessages({ messages: [row] });
        assert((await f.contextIds()).includes('old-result'), 'ordinary tokenEstimate fields remain transcript data');
        delete row.content.metadata.application;
        row.content.parts[0].providerMetadata.mastra.tokenEstimate.caller = {
            v: 1,
            source: 'application',
            key: 'caller',
            tokens: 10,
        };
        await f.memory.saveMessages({ messages: [row] });
        assert((await f.contextIds()).includes('old-result'), 'unknown caller cache entries are preserved');
    });

    test(`${strategy} reads legacy digests and upgrades on successful compaction`, async (t) => {
        const f = await fixture(t, strategy);
        assert.equal(await f.memory.compact(f.threadId, f.resourceId), true);
        const checkpoint = await f.checkpoint();
        // Legacy hashes used the SDK's source-ordered context, while recall has its own ordering/projection.
        const { messages: rows } = await Memory.prototype.getContext.call(f.memory, {
            threadId: f.threadId,
            resourceId: f.resourceId,
        });
        const covered = rows.filter((m) => checkpoint.summarizedMessageIds.includes(m.id));
        checkpoint.digestVersion = 99;
        await f.memory.updateThreadMetadata({
            threadId: f.threadId,
            resourceId: f.resourceId,
            update: () => ({ htpCompactionCheckpoints: { [strategy]: checkpoint } }),
        });
        assert((await f.contextIds()).includes('old-result'), 'unsupported digest versions expose raw history');
        delete checkpoint.digestVersion;
        checkpoint.summaryDigest = createHash('sha256').update(JSON.stringify(covered)).digest('hex');
        await f.memory.updateThreadMetadata({
            threadId: f.threadId,
            resourceId: f.resourceId,
            update: () => ({ htpCompactionCheckpoints: { [strategy]: checkpoint } }),
        });
        assert(!(await f.contextIds()).includes('old-result'), 'an exact legacy digest is accepted');
        await f.memory.saveMessages({ messages: [f.message('new-result', 'assistant', [text('A newer result.')], 4)] });
        assert.equal(await f.memory.compact(f.threadId, f.resourceId), true);
        assert.equal((await f.checkpoint()).digestVersion, 2);
        assert(!(await f.contextIds()).includes('old-result'));
    });
}
