import assert from 'node:assert/strict';
import test from 'node:test';
import { MASTRA_RESOURCE_ID_KEY, MASTRA_THREAD_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { z } from 'zod';
import { createCodeModeTools } from '../dist/runtime/code-mode.js';
import { ExecutionProgressProcessor } from '../dist/runtime/execution-progress.js';

async function fixture(name, args, read) {
    const processor = new ExecutionProgressProcessor({ stagnantSteps: 3 });
    const context = {
        state: {},
        requestContext: new RequestContext(),
        messages: [{ id: 'request', role: 'user', content: { format: 2, parts: [] } }],
        messageList: { clearSystemMessages() {}, addSystem() {} },
        abort(reason) {
            throw new Error(reason);
        },
    };
    const input = () => processor.processInputStep(context);
    const result = (name, args, result) => processor.processToolResult({ ...context, toolName: name, args, result });
    const begin = async () => {
        await input();
        processor.processOutputStep({ ...context, toolCalls: [{}], usage: { totalTokens: 1 } });
    };
    // Only the reader boundary is synthetic; QuickJS, previews, paging and the
    // progress processor use their production implementations.
    const code = createCodeModeTools({
        plainTools: async () => ({ [name]: { inputSchema: z.object({}).passthrough(), execute: read } }),
        hooks: { nestedTools: (tools) => tools },
    });
    const tool = code.toolFor();
    assert.equal(await code.prepare(), true);
    const messages = [];
    const execution = { requestContext: context.requestContext, getMessages: () => messages };
    const program = async (source) => {
        await begin();
        const value = await tool.execute({ code: source }, execution);
        assert.equal(value.success, true);
        messages.push({
            content: {
                parts: [
                    {
                        type: 'tool-invocation',
                        toolInvocation: {
                            toolName: 'execute_typescript',
                            state: 'result',
                            result: value,
                        },
                    },
                ],
            },
        });
        result('execute_typescript', { code: source }, value);

        return value;
    };
    const direct = async (value) => {
        await begin();
        result(name, args, value);
    };
    const planning = async () => {
        await begin();
        result('task_update', { id: 'fix' }, { status: 'in_progress' });
    };

    return { context, input, begin, result, program, direct, planning, tool, execution };
}

const readers = [
    ['search_content', { path: '.', pattern: 'DELIVERY_FACT' }, 'source.ts:42:DELIVERY_FACT'],
    ['find_files', { pattern: '**/*.ts' }, 'DELIVERY_FACT.ts'],
    ['file_info', { path: 'source.ts' }, { path: 'source.ts', type: 'file', label: 'DELIVERY_FACT', size: 10 }],
    ['lsp_inspect', { path: 'source.ts' }, { path: 'source.ts', symbols: [{ name: 'DELIVERY_FACT' }] }],
    [
        'lsp_diagnostics',
        { paths: ['source.ts'] },
        { files: [{ path: 'source.ts', diagnostics: [{ message: 'DELIVERY_FACT' }] }] },
    ],
];

for (const [name, args, value] of readers) {
    for (const hidden of [false, true]) {
        test(`${name}: ${hidden ? 'first hidden delivery progresses' : 'visible delivery remains a repeat'}`, async () => {
            const f = await fixture(name, args, async () => value);
            const call = `await external_${name}(${JSON.stringify(args)})`;
            const source = hidden
                ? `return {padding:'p'.repeat(14000), ...Object.fromEntries(Array.from({length:15},(_,i)=>['filler'+i,'filler'])), target:${call}};`
                : `return ${call};`;
            const outcome = await f.program(source);
            assert.equal(JSON.stringify(f.tool.toModelOutput(outcome)).includes('DELIVERY_FACT'), !hidden);
            await f.planning();
            await f.planning();
            await f.direct(value);

            if (!hidden) {
                await assert.rejects(f.input(), /Execution stalled: 3 evidence steps/);

                return;
            }

            await f.input();
            assert.equal(f.context.state.progress.stagnant, 0);
            for (let i = 0; i < 3; i++) await f.direct(value);
            await assert.rejects(f.input(), /Execution stalled: 3 evidence steps/);
        });
    }
}

for (const next of ['view', 'program', 'cold view']) {
    test(`paged source lines do not receive duplicate delivery credit from ${next}`, async (t) => {
        const fact = '2→PAGED_FACT with a quote " and literal \\n and emoji 😀';
        const source = `source.ts\n1→${'a'.repeat(9000)}\n${fact}\n3→${'b'.repeat(9000)}`;
        let returned = source;
        const args = { path: 'source.ts' };
        const f = await fixture('view', args, async () => returned);
        const outcome = await f.program(
            "return {padding:'p'.repeat(14000), 'source.ts': await external_view({path:'source.ts'})};",
        );

        assert.equal(JSON.stringify(f.tool.toModelOutput(outcome)).includes('PAGED_FACT'), false);
        const serialized = JSON.stringify(outcome);
        const offset = serialized.indexOf('2→PAGED_FACT');
        let pager = f.tool;
        let execution = f.execution;

        if (next === 'cold view') {
            const storage = new LibSQLStore({ id: 'paged-delivery', url: 'file::memory:' });
            await storage.init();
            t.after(() => storage.close());
            const memory = new Memory({ storage });
            await memory.createThread({ threadId: 'page-thread', resourceId: 'page-resource' });
            await memory.saveMessages({
                messages: [
                    {
                        id: 'page-source',
                        role: 'assistant',
                        threadId: 'page-thread',
                        resourceId: 'page-resource',
                        createdAt: new Date('2026-01-01T00:00:00Z'),
                        content: {
                            format: 2,
                            parts: [
                                {
                                    type: 'tool-invocation',
                                    toolInvocation: {
                                        state: 'result',
                                        toolName: 'execute_typescript',
                                        toolCallId: 'source-call',
                                        args: { code: 'fixture' },
                                        result: outcome,
                                    },
                                },
                            ],
                        },
                    },
                ],
            });
            f.context.requestContext.set(MASTRA_THREAD_ID_KEY, 'page-thread');
            f.context.requestContext.set(MASTRA_RESOURCE_ID_KEY, 'page-resource');
            const cold = createCodeModeTools({
                plainTools: async () => ({}),
                hooks: { nestedTools: (tools) => tools },
                storage,
            });

            pager = cold.toolFor();
            assert.equal(await cold.prepare(), true);
            execution = { requestContext: f.context.requestContext, getMessages: () => [] };
        }

        await f.begin();
        const pageArgs = { resultId: outcome.resultId, offset };
        const page = await pager.execute(pageArgs, execution);
        assert.equal(page.success, true);
        assert.ok(page.page.text.includes('PAGED_FACT'));
        f.result('execute_typescript', pageArgs, page);
        await f.planning();
        await f.planning();
        returned = `source.ts\n${fact}`;
        if (next !== 'program') await f.direct(returned);
        else await f.program("return await external_view({path:'source.ts'});");
        await assert.rejects(f.input(), /Execution stalled: 3 evidence steps/);
        assert.equal(JSON.stringify(outcome), serialized, 'delivery accounting preserves the historical result');
    });
}

for (const [name, args, value] of readers) {
    for (const next of ['native', 'program']) {
        test(`${name}: paging a complete result prevents duplicate ${next} delivery credit`, async () => {
            const f = await fixture(name, args, async () => value);
            const outcome = await f.program(
                `return {padding:'p'.repeat(14000), ...Object.fromEntries(Array.from({length:15},(_,i)=>['filler'+i,'filler'])), target:await external_${name}(${JSON.stringify(args)})};`,
            );
            const serialized = JSON.stringify(outcome);
            assert.equal(JSON.stringify(f.tool.toModelOutput(outcome)).includes('DELIVERY_FACT'), false);
            const offset = serialized.indexOf('"target":') + '"target":'.length;
            await f.begin();
            const argsPage = { resultId: outcome.resultId, offset };
            const page = await f.tool.execute(argsPage, f.execution);
            assert.ok(page.page.text.includes('DELIVERY_FACT'));
            f.result('execute_typescript', argsPage, page);
            await f.planning();
            await f.planning();
            if (next === 'native') await f.direct(value);
            else await f.program(`return await external_${name}(${JSON.stringify(args)});`);
            await assert.rejects(f.input(), /Execution stalled: 3 evidence steps/);
        });
    }
}

for (const cut of ['start', 'end', 'rewritten']) {
    test(`a ${cut} page does not consume an undelivered complete source line`, async () => {
        const fact = `2→BOUNDARY_FACT${cut === 'end' ? 'x'.repeat(6100) : ''}`;
        const source = `source.ts\n1→${'a'.repeat(9000)}\n${fact}\n3→${'b'.repeat(9000)}`;
        const args = { path: 'source.ts' };
        const f = await fixture('view', args, async () => source);
        const outcome = await f.program(
            "return {padding:'p'.repeat(14000), 'source.ts': await external_view({path:'source.ts'})};",
        );
        const offset = JSON.stringify(outcome).indexOf('2→BOUNDARY_FACT') + (cut === 'start' ? 1 : 0);
        await f.begin();
        const pageArgs = { resultId: outcome.resultId, offset };
        const page = await f.tool.execute(pageArgs, f.execution);
        f.result(
            'execute_typescript',
            pageArgs,
            cut === 'rewritten' ? { ...page, page: { ...page.page, text: 'Hook replaced the page.' } } : page,
        );
        await f.planning();
        await f.planning();
        await f.direct(`source.ts\n${fact}`);
        await f.input();
        assert.equal(f.context.state.progress.stagnant, 0, 'the complete source line is still a first delivery');
    });
}

for (const shape of ['key', 'path', 'unidentified']) {
    test(`paged source identity is preserved for ${shape} results`, async () => {
        const fact = '2→SHARED_FACT';
        const source = `1→${'a'.repeat(9000)}\n${fact}\n3→${'b'.repeat(9000)}`;
        const f = await fixture('view', { path: 'a.ts' }, async () => source);
        let expression;

        if (shape === 'key') {
            expression = "{'a.ts':a, 'b.ts':b}";
        } else if (shape === 'path') {
            expression = "{content:a, path:'a.ts', other:b}";
        } else {
            expression = 'a';
        }

        const outcome = await f.program(
            `const a=await external_view({path:'a.ts'}); const b=await external_view({path:'b.ts'}); return ${expression};`,
        );

        assert.equal(JSON.stringify(f.tool.toModelOutput(outcome)).includes('SHARED_FACT'), false);
        await f.begin();
        const args = { resultId: outcome.resultId, offset: JSON.stringify(outcome).indexOf('2→SHARED_FACT') };
        const page = await f.tool.execute(args, f.execution);
        f.result('execute_typescript', args, page);
        await f.planning();
        await f.planning();
        await f.begin();
        f.result('view', { path: 'b.ts' }, fact);
        await f.input();
        assert.equal(f.context.state.progress.stagnant, 0, 'paging a.ts must not consume the identical line of b.ts');
        await f.planning();
        await f.planning();
        await f.direct(fact);

        if (shape === 'unidentified') {
            await f.input();
            assert.equal(
                f.context.state.progress.stagnant,
                0,
                'headerless and unlabelled pages cannot prove file identity',
            );
        } else {
            await assert.rejects(f.input(), /Execution stalled: 3 evidence steps/);
        }
    });
}

for (const mode of ['unique', 'ambiguous', 'header']) {
    const ambiguous = mode === 'ambiguous';
    let description = 'uses unique fetched structural identity';

    if (ambiguous) {
        description = 'preserves ambiguous source identity';
    } else if (mode === 'header') {
        description = 'uses its file header';
    }

    test(`paged reader text ${description}`, async () => {
        const value =
            mode === 'header'
                ? 'a.ts\nFORMATTED_FACT'
                : JSON.stringify({ symbols: [{ name: 'FORMATTED_FACT', kind: 'function' }] }, null, 2);
        const args = { path: 'a.ts' };
        const f = await fixture('lsp_inspect', args, async () => value);
        const outcome = await f.program(
            `const a=await external_lsp_inspect({path:'a.ts'}); ${ambiguous ? "await external_lsp_inspect({path:'b.ts'});" : ''} return {padding:'p'.repeat(14000), ...Object.fromEntries(Array.from({length:15},(_,i)=>['filler'+i,'filler'])), target:${mode === 'header' ? '{wrapped:a}' : 'a'}};`,
        );

        assert.equal(JSON.stringify(f.tool.toModelOutput(outcome)).includes('FORMATTED_FACT'), false);
        await f.begin();
        const marker = '"target":';
        const argsPage = {
            resultId: outcome.resultId,
            offset: JSON.stringify(outcome).indexOf(marker) + marker.length,
        };
        const page = await f.tool.execute(argsPage, f.execution);
        f.result('execute_typescript', argsPage, page);
        await f.planning();
        await f.planning();
        await f.direct(value);
        if (ambiguous) {
            await f.input();
            assert.equal(f.context.state.progress.stagnant, 0);
        } else await assert.rejects(f.input(), /Execution stalled: 3 evidence steps/);
    });
}

for (const name of ['lsp_inspect', 'file_info']) {
    test(`${name}: an unlabelled preview cannot consume identical results from two files`, async () => {
        const value = { symbols: [{ name: 'SAME_FACT' }] };
        const f = await fixture(name, { path: 'b.ts' }, async () => value);
        await f.program(
            `const a=await external_${name}({path:'a.ts'}); await external_${name}({path:'b.ts'}); return a;`,
        );
        await f.planning();
        await f.planning();
        await f.direct(value);
        await f.input();
        assert.equal(f.context.state.progress.stagnant, 0, 'the first identified delivery of b.ts must be admitted');
        for (let i = 0; i < 3; i++) await f.direct(value);
        await assert.rejects(f.input(), /Execution stalled: 3 evidence steps/);
    });
}

for (const cut of ['key', 'value']) {
    test(`a preview cut inside a container ${cut} does not consume an older complete value`, async () => {
        const old = { path: 'a.ts', token: 'KNOWN' };
        const expanded = { ...old, ['k'.repeat(150)]: 'hidden' };

        if (cut === 'value') {
            delete expanded['k'.repeat(150)];
            expanded['p'.repeat(55)] = 123456789012345;
            expanded.tail = 'x'.repeat(200);
        }

        let reads = 0;
        const f = await fixture('lsp_inspect', { path: 'a.ts' }, async () => (reads++ === 0 ? old : expanded));
        const outcome = await f.program(
            "await external_lsp_inspect({path:'a.ts'}); const b=await external_lsp_inspect({path:'a.ts'}); return {padding:'p'.repeat(14000), target:b};",
        );

        assert.ok(JSON.stringify(f.tool.toModelOutput(outcome)).includes('KNOWN'));
        await f.planning();
        await f.planning();
        await f.direct(old);
        await f.input();
        assert.equal(f.context.state.progress.stagnant, 0);
    });
}

test('identical page payloads for distinct source files still count their new delivered lines', async () => {
    const f = await fixture(
        'view',
        { path: 'a.ts' },
        async ({ path }) => `${path}\n1→${'a'.repeat(9000)}\n2→SAME_PAGE_FACT\n3→${'b'.repeat(9000)}`,
    );
    const outcomes = [];

    for (const path of ['a.ts', 'b.ts']) {
        outcomes.push(
            await f.program(`return {padding:'p'.repeat(14000), target: await external_view({path:'${path}'})};`),
        );
    }

    const page = async (outcome) => {
        await f.begin();
        const args = { resultId: outcome.resultId, offset: JSON.stringify(outcome).indexOf('2→SAME_PAGE_FACT') };
        const value = await f.tool.execute(args, f.execution);
        f.result('execute_typescript', args, value);

        return value.page;
    };
    const first = await page(outcomes[0]);
    await f.planning();
    await f.planning();
    const second = await page(outcomes[1]);
    assert.deepEqual(second, first, 'source headers and result IDs are absent from these identical page payloads');
    await f.input();
    assert.equal(f.context.state.progress.stagnant, 0);
    await f.planning();
    await f.planning();
    await page(outcomes[1]);
    await assert.rejects(f.input(), /Execution stalled: 3 evidence steps/);
});

test('an incomplete preview container still delivers its complete child', async () => {
    const value = { path: 'a.ts', token: 'KNOWN' };
    const f = await fixture('lsp_inspect', { path: 'a.ts' }, async () => value);
    await f.program(
        "const a=await external_lsp_inspect({path:'a.ts'}); return {padding:'p'.repeat(14000), target:{child:a, ['k'.repeat(150)]:'hidden'}};",
    );
    await f.planning();
    await f.planning();
    await f.direct(value);
    await assert.rejects(f.input(), /Execution stalled: 3 evidence steps/);
});

test('a labelled program preview consumes only the identified reader source', async () => {
    const value = { symbols: [{ name: 'SAME_FACT' }] };
    const f = await fixture('lsp_inspect', { path: 'a.ts' }, async () => value);
    await f.program(
        "const a=await external_lsp_inspect({path:'a.ts'}); await external_lsp_inspect({path:'b.ts'}); return {'a.ts':a};",
    );
    await f.planning();
    await f.planning();
    await f.direct(value);
    await assert.rejects(f.input(), /Execution stalled: 3 evidence steps/);
});

test('cached reader pages avoid full-result rescans for sequential and random offsets', async (t) => {
    const source =
        'a.ts\n' + Array.from({ length: 1500 }, (_, i) => `${i + 1}→PAGE_FACT_${i + 1} ${'x'.repeat(70)}`).join('\n');
    const f = await fixture('view', { path: 'a.ts' }, async () => source);
    const outcome = await f.program("return {'a.ts':await external_view({path:'a.ts'})};");
    const text = JSON.stringify(outcome);
    let inspected = 0;
    const observed = new Proxy(Object(text), {
        get(target, key) {
            if (typeof key === 'string' && /^\d+$/.test(key)) inspected++;
            const value = Reflect.get(target, key);

            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
    const stringify = JSON.stringify;

    // Observe the actual cached string's character inspections. All JSON bytes
    // and native String methods stay unchanged; no wall-clock threshold is used.
    JSON.stringify = function (...args) {
        return args.length === 1 && args[0] === outcome ? observed : Reflect.apply(stringify, JSON, args);
    };

    t.after(() => {
        JSON.stringify = stringify;
    });

    const read = async (number) => {
        const offset = text.indexOf(`${number}→PAGE_FACT_${number} `);
        await f.begin();
        const args = { resultId: outcome.resultId, offset };
        const page = await f.tool.execute(args, f.execution);
        assert.equal(page.page.text, text.slice(offset, offset + 6000));
        f.result('execute_typescript', args, page);
    };

    await read(1);
    const prepared = inspected;
    assert.ok(prepared > text.length, 'the first page really inspected the serialized result');
    const pages = [50, 100, 500, 900, 20, 1400];
    for (const number of pages) await read(number);
    assert.ok(
        inspected - prepared <= pages.length * 12000,
        'later cached pages may inspect page-sized data, not rescan the full result',
    );
});

for (const projection of ['program', 'page']) {
    test(`an ambiguous ${projection} result cannot consume another search query's evidence`, async () => {
        const value = 'No matching files.';
        const f = await fixture('search_content', { pattern: 'second' }, async () => value);
        const result =
            projection === 'page'
                ? "{padding:'p'.repeat(14000), ...Object.fromEntries(Array.from({length:15},(_,i)=>['filler'+i,'filler'])), target:a}"
                : 'a';
        const outcome = await f.program(
            `const a=await external_search_content({pattern:'first'}); await external_search_content({pattern:'second'}); return ${result};`,
        );

        if (projection === 'page') {
            await f.begin();
            const marker = '"target":';
            const args = {
                resultId: outcome.resultId,
                offset: JSON.stringify(outcome).indexOf(marker) + marker.length,
            };
            const page = await f.tool.execute(args, f.execution);
            f.result('execute_typescript', args, page);
        }

        await f.planning();
        await f.planning();
        await f.direct(value);
        await f.input();
        assert.equal(f.context.state.progress.stagnant, 0);
        for (let i = 0; i < 3; i++) await f.direct(value);
        await assert.rejects(f.input(), /Execution stalled: 3 evidence steps/);
    });
}
