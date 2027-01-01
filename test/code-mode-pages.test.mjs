import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MASTRA_RESOURCE_ID_KEY, MASTRA_THREAD_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { Memory } from '@mastra/memory';
import { createCodeModeTools } from '../dist/runtime/code-mode.js';
import { RuntimeStorage } from '../dist/runtime/storage.js';

const id = '2af829a5-2348-4c91-aacd-bf748b45ef8b';
const saved = {
    success: false,
    resultId: id,
    logs: ['long log '.repeat(2500)],
    error: { message: 'Failure retained at end' },
};

test('Code Mode pages full persisted results after compaction, preserving errors and refusing other threads', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'htp-code-pages-'));
    const storage = new RuntimeStorage({ id: 'code-pages-fixture', path: join(directory, 'history.db') });
    await storage.init();
    t.after(async () => {
        await storage.close();
        await rm(directory, { recursive: true, force: true });
    });
    const memoryApi = new Memory({ storage });

    for (const threadId of ['origin', 'other']) {
        await memoryApi.createThread({ threadId, resourceId: 'workspace' });
    }

    const memory = await storage.getStore('memory');
    await memory.saveMessages({
        messages: [
            {
                id: 'old-result',
                threadId: 'origin',
                resourceId: 'workspace',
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
                                toolCallId: 'original-call',
                                args: { code: 'fixture' },
                                result: saved,
                            },
                        },
                    ],
                },
            },
        ],
    });
    const code = createCodeModeTools({
        plainTools: async () => ({}),
        hooks: { nestedTools: (tools) => tools },
        storage,
    });
    const tool = code.toolFor(undefined);
    assert.equal(await code.prepare(), true);
    const context = (threadId, resourceId = 'workspace') => ({
        requestContext: new RequestContext([
            [MASTRA_THREAD_ID_KEY, threadId],
            [MASTRA_RESOURCE_ID_KEY, resourceId],
        ]),
        getMessages: () => [],
    });
    const serialized = JSON.stringify(saved);
    let reconstructed = '';
    let offset = 0;

    while (offset < serialized.length) {
        const response = await tool.execute({ resultId: id, offset }, context('origin'));
        assert.equal(response.success, true);
        assert.equal(response.page.offset, offset);
        assert.ok(response.page.text.length > 0);
        assert.ok(response.page.text.length <= 6000);
        assert.equal(response.page.totalCharacters, serialized.length);
        reconstructed += response.page.text;
        offset += response.page.text.length;
        assert.equal(response.page.nextOffset, offset < serialized.length ? offset : undefined);
    }

    assert.deepEqual(JSON.parse(reconstructed), saved);
    const atEnd = await tool.execute({ resultId: id, offset: serialized.length }, context('origin'));
    assert.equal(atEnd.page.text, '');
    assert.match(
        (await tool.execute({ resultId: id, offset: serialized.length + 1 }, context('origin'))).error.message,
        /beyond/,
    );

    for (const identity of [context('other'), context('origin', 'wrong-workspace'), { getMessages: () => [] }]) {
        const result = await tool.execute({ resultId: id, offset: 0 }, identity);
        assert.equal(result.success, false);
        assert.match(result.error.message, /not available/);
        assert.doesNotMatch(JSON.stringify(result), /Failure retained|long log/);
    }

    const preview = tool.toModelOutput(saved);
    assert.ok(preview.value.length <= 8000);
    assert.match(preview.value, /failed.*truncated/);
    assert.match(preview.value, /Error: Failure retained at end/);
    assert.equal(tool.toModelOutput({ success: true, result: 'small' }).value.result, 'small');
    assert.match(
        (await tool.execute({ code: 'return 1;', resultId: id }, context('origin'))).error.message,
        /either code or resultId/,
    );
});
