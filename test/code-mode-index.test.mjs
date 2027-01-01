import assert from 'node:assert/strict';
import test from 'node:test';
import { MASTRA_RESOURCE_ID_KEY, MASTRA_THREAD_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { z } from 'zod';
import { createCodeModeTools } from '../dist/runtime/code-mode.js';

const resultId = '2af829a5-2348-4c91-aacd-bf748b45ef8b';

async function fixture(read = async () => 'unused') {
    const messages = [];
    const code = createCodeModeTools({
        plainTools: async () => ({
            view: {
                description: 'Synthetic file boundary.',
                inputSchema: z.object({ path: z.string() }),
                execute: read,
            },
        }),
        hooks: { nestedTools: (tools) => tools },
        storage: {
            getStore: async () => {
                throw new Error('This live result must not require a storage read');
            },
        },
    });
    const tool = code.toolFor(undefined);
    assert.equal(await code.prepare(), true);

    return {
        tool,
        context: { requestContext: new RequestContext(), getMessages: () => messages },
        remember(outcome) {
            messages.push({
                content: {
                    parts: [
                        {
                            type: 'tool-invocation',
                            toolInvocation: { toolName: 'execute_typescript', state: 'result', result: outcome },
                        },
                    ],
                },
            });
        },
    };
}

function section(preview, label) {
    const line = preview.split('\n').find((line) => line.includes(`: ${label} = `));
    assert.ok(line, `the bounded preview must expose ${label}`);
    const match = /offset (\d+), length (\d+):/.exec(line);
    assert.ok(match, 'each section supplies a usable full-JSON offset and length');

    return { offset: Number(match[1]), length: Number(match[2]) };
}

test('native Code Mode index retrieves a hidden batch result without repeating source reads', async () => {
    const requested = [];
    const files = {
        'first.ts': `first.ts\n${'A'.repeat(12_000)}`,
        'later.ts': 'later.ts\nLATER_RESULT_FACT: deployment needs approval.',
    };
    // Only the file boundary is fake. QuickJS execution, tool validation,
    // preview rendering and cached result paging use the real Code Mode wrapper.
    const f = await fixture(async ({ path }) => {
        requested.push(path);

        return files[path];
    });
    const outcome = await f.tool.execute(
        { code: "return await Promise.all([external_view({path:'first.ts'}), external_view({path:'later.ts'})]);" },
        f.context,
    );

    assert.equal(outcome.success, true);
    const original = structuredClone(outcome);
    f.remember(outcome);
    const preview = f.tool.toModelOutput(outcome).value;
    assert.ok(preview.length <= 8_000);
    assert.match(preview, /LATER_RESULT_FACT/);
    const indexed = section(preview, 'result[1]');
    const serialized = JSON.stringify(outcome);
    assert.equal(JSON.parse(serialized.slice(indexed.offset, indexed.offset + indexed.length)), files['later.ts']);
    const page = await f.tool.execute({ resultId: outcome.resultId, offset: indexed.offset }, f.context);
    assert.equal(page.success, true);
    assert.match(page.page.text, /LATER_RESULT_FACT/);
    assert.deepEqual(requested, ['first.ts', 'later.ts']);
    assert.deepEqual(outcome, original, 'the index and paging preserve the complete original result');
});

test('section offsets use exact serialized positions for escaped keys, duplicates and nested values', async () => {
    const f = await fixture();
    const duplicate = { note: 'brackets {[]} and quote " and backslash \\ and emoji 😀' };
    const returned = {
        first: 'large '.repeat(2_500),
        'quoted"key\\': duplicate,
        'same/value': duplicate,
        empty: '',
        nested: [false, null, 42, ['text', { child: 'value' }]],
    };
    const outcome = { success: true, result: returned, logs: [], resultId };
    const serialized = JSON.stringify(outcome);
    const preview = f.tool.toModelOutput(outcome).value;
    const offsets = [];

    for (const [key, expected] of Object.entries(returned)) {
        const { offset, length } = section(preview, `result[${JSON.stringify(key)}]`);
        assert.deepEqual(JSON.parse(serialized.slice(offset, offset + length)), expected);
        offsets.push(offset);
    }

    assert.ok(
        offsets.every((offset, i) => i === 0 || offset > offsets[i - 1]),
        'duplicate values have distinct offsets',
    );
});

test('the section index finds the actual returned result after long logs and preserves failure diagnostics', async () => {
    const f = await fixture();
    const outcome = {
        success: false,
        logs: ['literal "result": [not the returned value] '.repeat(500)],
        error: { message: 'The third file was unavailable.' },
        result: ['FIRST_PARTIAL_FACT', 'SECOND_PARTIAL_FACT'],
        resultId,
    };
    const preview = f.tool.toModelOutput(outcome).value;
    assert.match(preview, /Error: The third file was unavailable/);
    const { offset, length } = section(preview, 'result[1]');
    assert.equal(JSON.parse(JSON.stringify(outcome).slice(offset, offset + length)), 'SECOND_PARTIAL_FACT');
    assert.ok(preview.length <= 8_000);
});

test('many result sections and long keys keep previews bounded and expose where omitted sections begin', async () => {
    const f = await fixture();
    const result = Object.fromEntries(
        Array.from({ length: 40 }, (_, i) => [`key-${i}-${'long'.repeat(100)}`, `file-${i}.ts\n${'x'.repeat(500)}`]),
    );
    const outcome = { success: true, result, resultId };
    const preview = f.tool.toModelOutput(outcome).value;
    assert.ok(preview.length <= 8_000);
    const entries = preview.split('\n').filter((line) => /^- offset \d+/.test(line));
    assert.ok(entries.length > 0 && entries.length <= 16);
    const remainder = /More result sections begin at offset (\d+)/.exec(preview);
    assert.ok(remainder);
    const serialized = JSON.stringify(outcome);
    assert.ok(Number(remainder[1]) > 0 && Number(remainder[1]) < serialized.length);
});

test('indexed offsets survive native persistence and a cold reader after the live result leaves context', async (t) => {
    const storage = new LibSQLStore({ id: 'code-index-storage', url: 'file::memory:' });
    await storage.init();
    t.after(() => storage.close());
    const memory = new Memory({ storage });
    await memory.createThread({ threadId: 'indexed-thread', resourceId: 'indexed-resource' });
    const outcome = {
        success: true,
        result: { first: 'first.ts\n' + 'a'.repeat(12_000), later: 'later.ts\nPERSISTED_LATER_FACT' },
        logs: [],
        resultId,
    };
    const f = await fixture();
    const { offset, length } = section(f.tool.toModelOutput(outcome).value, 'result["later"]');
    await memory.saveMessages({
        messages: [
            {
                id: 'indexed-message',
                role: 'assistant',
                threadId: 'indexed-thread',
                resourceId: 'indexed-resource',
                createdAt: new Date('2026-01-01T00:00:00Z'),
                content: {
                    format: 2,
                    parts: [
                        {
                            type: 'tool-invocation',
                            toolInvocation: {
                                state: 'result',
                                toolName: 'execute_typescript',
                                toolCallId: 'indexed-call',
                                args: { code: 'fixture' },
                                result: outcome,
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
    const context = {
        requestContext: new RequestContext([
            [MASTRA_THREAD_ID_KEY, 'indexed-thread'],
            [MASTRA_RESOURCE_ID_KEY, 'indexed-resource'],
        ]),
        getMessages: () => [],
    };
    const page = await tool.execute({ resultId, offset }, context);
    assert.equal(page.success, true);
    assert.equal(JSON.parse(page.page.text.slice(0, length)), 'later.ts\nPERSISTED_LATER_FACT');
    const store = await storage.getStore('memory');
    const saved = await store.listMessages({ threadId: 'indexed-thread', perPage: false });
    assert.deepEqual(saved.messages[0].content.parts[0].toolInvocation.result, outcome);
});
