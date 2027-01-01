import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LibSQLStore } from '@mastra/libsql';
import { CompactionMemory } from '../dist/runtime/compaction.js';
import { OllamaGateway } from '../dist/runtime/models.js';
import { SettingsStore } from '../dist/runtime/settings.js';

const { ReadableStream } = globalThis;
const attachmentUrl =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADUlEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
const attachmentParts = [
    { type: 'text', text: 'Inspect this small image for the task.' },
    {
        type: 'file',
        mediaType: 'image/png',
        data: attachmentUrl,
        filename: 'tiny.png',
    },
];
const cavemanMarker = 'Write terse observations using short fragments.';

function imageParts(prompt) {
    return prompt
        .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
        .filter((part) => {
            if (part.type === 'image') return true;

            return part.type === 'file' && (part.mimeType ?? part.mediaType)?.toLowerCase().startsWith('image/');
        });
}

function imageBytes(part) {
    const data = part.image ?? part.data;
    if (data instanceof Uint8Array) return Buffer.from(data);
    if (data instanceof ArrayBuffer) return Buffer.from(data);

    if (typeof data === 'string') {
        if (data.startsWith('data:')) {
            const [metadata, encoded] = data.split(',', 2);

            return Buffer.from(encoded, metadata?.includes(';base64') ? 'base64' : 'utf8');
        }

        return Buffer.from(data, 'base64');
    }

    return undefined;
}

async function fixture(t, { legacy = false } = {}) {
    const root = await mkdtemp(join(tmpdir(), 'htp-compaction-options-'));
    const storage = new LibSQLStore({ id: 'compaction-options-fixture', url: 'file::memory:' });
    const settings = new SettingsStore(join(root, 'settings.json'));
    settings.update({
        workingContextTokens: 4_000,
        compactionModelId: 'mock/observer',
        compactionReflectorModelId: 'mock/reflector',
        compactionMessageTokens: 1,
        compactionObservationTokens: 1,
        compactionCaveman: true,
        ...(!legacy && { compactionObserveAttachments: false }),
    });

    const sampled = [];
    const outputFor = (modelId) =>
        modelId === 'reflector'
            ? '<observations>\nDate: Dec 11, 2026\n* 🔴 (09:00) User shared a PNG; task details retained.\n</observations>'
            : '<observations>\nDate: Dec 11, 2026\n* 🔴 (09:00) User shared a PNG attachment for the task.\n</observations>';
    const gateway = {
        id: 'mock',
        name: 'Compaction options fixture',
        handlesModel: (id) => id.startsWith('mock/'),
        async getApiKey() {
            return 'fixture';
        },
        async fetchProviders() {
            return {};
        },
        buildUrl() {
            return undefined;
        },
        resolveLanguageModel({ modelId }) {
            const complete = (prompt) => {
                sampled.push({ modelId, prompt });

                return {
                    content: [{ type: 'text', text: outputFor(modelId) }],
                    finishReason: 'stop',
                    usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
                    warnings: [],
                };
            };

            return {
                specificationVersion: 'v2',
                provider: 'mock',
                modelId,
                supportedUrls: {},
                async doGenerate({ prompt }) {
                    return complete(prompt);
                },
                async doStream({ prompt }) {
                    const result = complete(prompt);

                    return {
                        stream: new ReadableStream({
                            start(stream) {
                                stream.enqueue({ type: 'stream-start', warnings: [] });
                                stream.enqueue({ type: 'text-start', id: 'text' });
                                stream.enqueue({ type: 'text-delta', id: 'text', delta: result.content[0].text });
                                stream.enqueue({ type: 'text-end', id: 'text' });
                                stream.enqueue({
                                    type: 'finish',
                                    finishReason: 'stop',
                                    usage: result.usage,
                                });
                                stream.close();
                            },
                        }),
                    };
                },
            };
        },
    };

    const memory = new CompactionMemory(storage, settings, new OllamaGateway(), [gateway]);
    t.after(async () => {
        await storage.close();
        await rm(root, { recursive: true, force: true });
    });

    return { memory, sampled, settings, storage };
}

async function compactWithAttachment(memory, storage, sampled, threadId, parts = attachmentParts) {
    const resourceId = `${threadId}-resource`;
    const native = await memory.forModel('mock/main');
    await native.createThread({ threadId, resourceId });
    await native.saveMessages({
        messages: [
            {
                id: `${threadId}-user`,
                role: 'user',
                threadId,
                resourceId,
                createdAt: new Date('2026-12-11T09:00:00.000Z'),
                content: { format: 2, parts },
            },
        ],
    });
    assert.equal(await memory.compact(threadId, resourceId, 'mock/main'), true);

    const observer = sampled.find(({ modelId }) => modelId === 'observer');
    const reflector = sampled.find(({ modelId }) => modelId === 'reflector');
    const stored = await (await storage.getStore('memory')).listMessages({ threadId, perPage: false });
    const original = stored.messages.find(({ id }) => id === `${threadId}-user`);
    assert.ok(original, 'the original user message remains in the transcript');

    return {
        observer: JSON.stringify(observer?.prompt),
        observerPrompt: observer?.prompt,
        reflector: JSON.stringify(reflector?.prompt),
        original,
    };
}

test('observational compaction routes Observer and Reflector independently with caveman guidance', async (t) => {
    const { memory, sampled, storage } = await fixture(t);
    const first = await compactWithAttachment(memory, storage, sampled, 'attachments-disabled');

    assert.ok(first.observer, 'the separately configured Observer model receives the observation request');
    assert.ok(first.reflector, 'the separately configured Reflector model receives the reflection request');
    assert.ok(sampled.some(({ modelId }) => modelId === 'observer'));
    assert.ok(sampled.some(({ modelId }) => modelId === 'reflector'));
    assert.ok(first.observer.includes('Inspect this small image for the task.'));
    assert.ok(first.observer.includes(cavemanMarker), 'caveman guidance reaches the Observer');
    assert.ok(first.reflector.includes(cavemanMarker), 'caveman guidance reaches the Reflector');
});

test('attachment policy filters Observer input while preserving the stored transcript', async (t) => {
    const { memory, sampled, settings, storage } = await fixture(t);
    const first = await compactWithAttachment(memory, storage, sampled, 'attachments-disabled');
    assert.ok(first.observer.includes('[Image #1: tiny.png]'), 'false keeps the attachment placeholder');
    assert.deepEqual(imageParts(first.observerPrompt), [], 'false excludes image parts from Observer input');
    assert.deepEqual(
        first.original.content.parts,
        attachmentParts,
        'filtering does not rewrite stored transcript data',
    );

    sampled.length = 0;
    settings.update({ compactionObserveAttachments: true });
    const second = await compactWithAttachment(memory, storage, sampled, 'attachments-enabled');
    const forwardedImages = imageParts(second.observerPrompt);
    assert.ok(forwardedImages.length > 0, 'true forwards an image part to the Observer');
    assert.deepEqual(
        imageBytes(forwardedImages[0]),
        Buffer.from(attachmentUrl.split(',', 2)[1], 'base64'),
        'the Observer receives the synthetic PNG bytes even if the SDK converts the data URL',
    );
    assert.deepEqual(
        second.original.content.parts,
        attachmentParts,
        'forwarding also preserves the original transcript',
    );
    assert.ok(sampled.some(({ modelId }) => modelId === 'observer'));
    assert.ok(sampled.some(({ modelId }) => modelId === 'reflector'));
});

test('legacy attachment defaults retain the SDK image/PDF allowlist while explicit auto remains permissive', async (t) => {
    const { memory, sampled, settings, storage } = await fixture(t, { legacy: true });
    const parts = [
        ...attachmentParts,
        {
            type: 'file',
            mimeType: 'application/pdf',
            data: 'data:application/pdf;base64,JVBERi0xLjQ=',
            filename: 'tiny.pdf',
        },
        {
            type: 'file',
            mimeType: 'application/zip',
            data: 'data:application/zip;base64,UEsDBA==',
            filename: 'tiny.zip',
        },
    ];
    const first = await compactWithAttachment(memory, storage, sampled, 'legacy-attachments', parts);
    const attachmentTypes = (prompt) =>
        prompt
            .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
            .filter((part) => part.type === 'file')
            .map((part) => part.mimeType ?? part.mediaType);

    assert.ok(imageParts(first.observerPrompt).length > 0, 'the legacy default forwards images');
    assert.deepEqual(
        attachmentTypes(first.observerPrompt),
        ['image/png', 'application/pdf'],
        'the legacy allowlist excludes ZIP payloads',
    );
    assert.deepEqual(first.original.content.parts, parts, 'filtering preserves all original attachments');

    sampled.length = 0;
    settings.update({ compactionObserveAttachments: 'auto' });
    const automatic = await compactWithAttachment(memory, storage, sampled, 'automatic-attachments', parts);
    assert.deepEqual(
        attachmentTypes(automatic.observerPrompt),
        ['image/png', 'application/pdf', 'application/zip'],
        'explicit auto keeps the SDK permissive fallback for this unknown fixture model',
    );
});

test('Pi reserve leaves half of small working budgets available and honors zero reserve', async (t) => {
    const { memory, settings } = await fixture(t);
    settings.update({ compactionStrategy: 'pi', compactionContextTokens: 128_000 });
    await (await memory.forModel('mock/main')).createThread({ threadId: 'pi-budgets', resourceId: 'pi' });

    for (const [budget, reserve, expected] of [
        [1_024, 16_384, 512],
        [1_025, 16_384, 513],
        [5_222, 16_384, 2_611],
        [10_444, 16_384, 5_222],
        [4_000, 10_000_000, 2_000],
        [4_000, 0, 4_000],
        [4_000, 500, 3_500],
        [32_768, 16_384, 16_384],
        [32_769, 16_384, 16_385],
        [60_000, 16_384, 43_616],
    ]) {
        settings.update({ workingContextTokens: budget, compactionReserveTokens: reserve });
        const usage = await memory.contextWindow('pi-budgets', 'pi', 'mock/main');
        assert.equal(usage.workingContextTokens, budget);
        assert.equal(usage.compactionThresholdTokens, expected, `budget ${budget}, reserve ${reserve}`);
    }
});
