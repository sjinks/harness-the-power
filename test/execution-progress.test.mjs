import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalSandbox } from '@mastra/core/workspace';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'vite';
import { createScorer } from '@mastra/core/evals';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { RequestContext } from '@mastra/core/request-context';
import { createOpenAI } from '@ai-sdk/openai';
import { z } from 'zod';
import { createCodeModeTools } from '../dist/runtime/code-mode.js';
import {
    ExecutionProgressProcessor,
    NATIVE_EXECUTION_MAX_STEPS,
    recordNestedRead,
} from '../dist/runtime/execution-progress.js';
import { buildAgentPrompt } from '../dist/runtime/prompts/agent-prompt.js';
import { ScriptedMockGateway } from '../dist/runtime/mock-model.js';

function fixture(limits = {}) {
    const processor = new ExecutionProgressProcessor(limits);
    const warnings = [];
    const state = {};
    const context = {
        state,
        messages: [
            {
                id: 'initial-request',
                role: 'user',
                content: { format: 2, parts: [{ type: 'text', text: 'Implement the requirement.' }] },
            },
        ],
        messageList: {},
        abort(reason) {
            throw new Error(reason);
        },
    };
    const input = async () => {
        const result = await processor.processInputStep(context);
        const request = processor.processLLMRequest({ ...context, prompt: [] });

        if (request) {
            warnings.push(request.prompt.at(-1).content[0].text);
        }

        return result;
    };
    const output = (calls = 0, text = '', tokens = 1) =>
        processor.processOutputStep({
            ...context,
            toolCalls: Array.from({ length: calls }, () => ({})),
            text,
            usage: { totalTokens: tokens },
        });
    const result = (toolName, args, value) =>
        processor.processToolResult({ ...context, toolName, args, result: value });
    const tool = async (
        name = 'execute_command',
        args = { command: 'npm test' },
        value = { exitCode: 0, stdout: 'passed' },
    ) => {
        await input();
        output(1);
        result(name, args, value);
    };

    return { processor, warnings, context, input, output, result, tool };
}

test('overlapping reads reuse evidence while missing lines and changed contents remain progress', async () => {
    const f = fixture();
    await f.tool('view', { path: 'source.ts', offset: 1, limit: 2 }, 'source.ts\n  1→first\n  2→second');
    await f.tool('view', { path: 'source.ts', offset: 2, limit: 1 }, 'source.ts\n  2→second');
    await f.input();
    assert.equal(f.context.state.progress.stagnant, 1);
    f.output(1);
    f.result('view', { path: 'source.ts', offset: 2, limit: 2 }, 'source.ts\n  2→second\n  3→third');
    await f.input();
    assert.equal(f.context.state.progress.stagnant, 0, 'new lines are new evidence');
    f.output(1);
    f.result('view', { path: 'source.ts', offset: 2, limit: 1 }, 'source.ts\n  2→changed');
    await f.input();
    assert.equal(f.context.state.progress.stagnant, 0, 'externally changed content is new evidence');
});

test('mixed new and repeated direct reads get reuse guidance without losing novel progress', async () => {
    const f = fixture();
    const lines = (path, value = 'known') => {
        const numbered = Array.from({ length: 12 }, (_, i) => `${i + 1}→${value}-${i}`).join('\n');

        return `${path}\n${numbered}`;
    };

    await f.tool('view', { path: 'a.ts' }, lines('a.ts'));
    await f.input();
    f.output(2);
    f.result('view', { path: 'a.ts' }, lines('a.ts'));
    f.result('view', { path: 'b.ts' }, lines('b.ts'));
    await f.input();
    assert.equal(f.context.state.progress.stagnant, 0, 'new evidence still resets stagnation');
    assert.match(f.warnings.at(-1), /Read reuse:.*batch also found new evidence/);
    f.output(1);
    f.result('view', { path: 'a.ts' }, lines('a.ts', 'changed'));
    await f.input();
    assert.equal(
        f.processor.processLLMRequest({ ...f.context, prompt: [] }),
        undefined,
        'changed bytes are not a redundant read',
    );
});

test('large replayed reads retain reuse guidance with linear retained-evidence traversal', async () => {
    const f = fixture();
    const size = 4096;
    const numbered = Array.from({ length: size }, (_, i) => `${i + 1}→source-${i}`).join('\n');
    const body = `large.ts\n${numbered}`;
    await f.tool('view', { path: 'large.ts' }, body);
    assert.equal(f.context.state.progress.surfaced.length, size);
    let elementReads = 0;
    // Measure retained-array traversal rather than timing or requiring a particular
    // membership data structure. The proxy returns every real value unchanged.
    f.context.state.progress.surfaced = new Proxy(f.context.state.progress.surfaced, {
        get(target, property, receiver) {
            if (typeof property === 'string' && /^(0|[1-9]\d*)$/.test(property)) elementReads++;

            return Reflect.get(target, property, receiver);
        },
    });
    await f.tool('view', { path: 'large.ts' }, body);
    assert.ok(
        elementReads <= 4 * size,
        `a replay must traverse retained evidence only a bounded number of times; read ${elementReads} elements`,
    );
    await f.input();
    assert.match(f.warnings.at(-1), /Read reuse:/);
    assert.equal(f.context.state.progress.stagnant, 1, 'an exact replay is still not new evidence');
});

test('nested read guidance counts only content already delivered, including mixed batches', async () => {
    const f = fixture();
    f.context.requestContext = new RequestContext();
    const codeMode = createCodeModeTools({
        plainTools: async () => ({
            view: {
                inputSchema: z.object({ path: z.string() }),
                execute: async ({ path }) => {
                    const numbered = Array.from({ length: 12 }, (_, i) => `${i + 1}→${path}-line-${i}`).join('\n');

                    return `${path}\n${numbered}`;
                },
            },
        }),
        hooks: { nestedTools: (tools) => tools },
    });
    const tool = codeMode.toolFor();
    assert.equal(await codeMode.prepare(), true);

    const call = async (code) => {
        await f.input();
        f.output(1);
        const result = await tool.execute(
            { code },
            {
                requestContext: f.context.requestContext,
                observe: { span: async (_name, execute) => execute(), log() {} },
            },
        );

        assert.equal(result.success, true, JSON.stringify(result));
        f.result('execute_typescript', { code }, result);
    };

    await call("const a=await external_view({path:'a.ts'}); await external_view({path:'b.ts'}); return a;");
    await call("return await external_view({path:'b.ts'});");
    await f.input();
    assert.equal(
        f.processor.processLLMRequest({ ...f.context, prompt: [] }),
        undefined,
        'fetched but previously hidden content is a first delivery',
    );
    f.output(0);
    await call("return await Promise.all([external_view({path:'b.ts'}),external_view({path:'c.ts'})]);");
    await f.input();
    assert.equal(f.context.state.progress.stagnant, 0);
    assert.match(f.warnings.at(-1), /Read reuse:/);
});

test('Code Mode batch rewrites and concurrent reads cannot manufacture new evidence', async () => {
    const f = fixture();
    f.context.requestContext = new RequestContext();
    let content = 'first';
    const codeMode = createCodeModeTools({
        plainTools: async () => ({
            view: {
                inputSchema: z.object({ path: z.string(), offset: z.number().optional() }),
                execute: async ({ path }) => `${path}\n  1→${content}\n  2→second`,
            },
        }),
        hooks: { nestedTools: (tools) => tools },
    });
    const tool = codeMode.toolFor();
    assert.equal(await codeMode.prepare(), true);

    const call = async (code) => {
        await f.input();
        f.output(1);
        const value = await tool.execute(
            { code },
            {
                requestContext: f.context.requestContext,
                observe: { span: async (_name, execute) => execute(), log() {} },
            },
        );

        assert.equal(value.success, true, JSON.stringify(value));
        f.result('execute_typescript', { code }, value);
    };

    await call("return await external_view({path:'source.ts'});");
    await call("return await external_view({path:'source.ts',offset:1});");
    content = 'externally changed';
    await call("return await external_view({path:'source.ts'});");
    await f.input();
    assert.equal(f.context.state.progress.stagnant, 0, 'changed nested read results reset stagnation');
    f.output(0);

    for (let index = 0; index < 3; index += 1) {
        await call(`console.log('batch ${index}'); return await Promise.all([
            external_view({path:'source.ts',offset:${index + 1}}),
            external_view({path:'source.ts'})
        ]);`);
    }

    await assert.rejects(f.input(), /Execution stalled: 3 evidence steps/);
});

test('fetched lines and surfaced subsets have separate bounded evidence histories', async () => {
    const f = fixture();
    f.context.requestContext = new RequestContext();
    const lines = Array.from({ length: 100 }, (_, i) => `  ${i + 1}→content ${i}`);

    for (let part = 0; part < 4; part += 1) {
        await f.input();
        f.output(1);
        recordNestedRead(f.context.requestContext, 'view', { path: 'source.ts' }, lines.join('\n'));
        f.result(
            'execute_typescript',
            { code: `subset ${part}` },
            { success: true, result: lines.slice(part * 25, (part + 1) * 25).join('\n') },
        );
    }

    await f.input();
    assert.equal(f.context.state.progress.stagnant, 0, 'each newly surfaced subset is progress');
});

test('non-view tools count newly surfaced structured and text subsets before pausing repeats', async () => {
    const files = Array.from({ length: 4 }, (_, index) => ({
        path: `file-${index}.ts`,
        diagnostics: [{ line: 1, character: 1, severity: 'error', message: 'same diagnostic' }],
    }));
    const cases = [
        ['lsp_diagnostics', { files }, (part) => ({ files: [files[part]] })],
        ['find_files', files.map(({ path }) => path).join('\n'), (part) => ({ path: files[part].path })],
        [
            'search_content',
            files.map(({ path }) => `${path}:1:match`).join('\n'),
            (part) => `${files[part].path}:1:match`,
        ],
        ['file_info', files.map(({ path }) => ({ path, size: 10 })), (part) => ({ path: files[part].path, size: 10 })],
        [
            'lsp_inspect',
            { symbols: files.map(({ path }) => ({ path, name: 'same symbol', kind: 'function' })) },
            (part) => ({ path: files[part].path, name: 'same symbol', kind: 'function' }),
        ],
    ];

    for (const [name, fetched, subset] of cases) {
        for (const log of [false, true]) {
            const f = fixture();
            f.context.requestContext = new RequestContext();

            for (let pass = 0; pass < 7; pass += 1) {
                await f.input();
                f.output(1);
                recordNestedRead(
                    f.context.requestContext,
                    name,
                    { path: '.', paths: files.map(({ path }) => path) },
                    fetched,
                );
                const value = subset(Math.min(pass, 3));
                f.result(
                    'execute_typescript',
                    {},
                    {
                        success: true,
                        result: log ? undefined : { batch: pass, evidence: value },
                        logs: log
                            ? [typeof value === 'string' ? value : JSON.stringify(value, null, 2)]
                            : [`diagnostic ${pass}`],
                    },
                );
            }

            await assert.rejects(f.input(), /Execution stalled: 3 evidence steps/, `${name}, log=${log}`);
        }
    }
});

test('non-view metadata and unfetched values cannot manufacture surfaced progress', async () => {
    const f = fixture();
    f.context.requestContext = new RequestContext();
    const fetched = {
        files: [
            { path: 'a.ts', diagnostics: [{ line: 1, message: 'known failure' }] },
            { path: 'b.ts', diagnostics: [{ line: 2, message: 'hidden failure' }] },
        ],
    };

    for (let pass = 0; pass < 4; pass += 1) {
        await f.input();
        f.output(1);
        recordNestedRead(f.context.requestContext, 'lsp_diagnostics', { paths: ['a.ts', 'b.ts'] }, fetched);
        f.result(
            'execute_typescript',
            {},
            {
                success: true,
                result: {
                    batch: pass,
                    label: `attempt ${pass}`,
                    evidence: fetched.files[0],
                    invented: { path: `unfetched-${pass}.ts`, diagnostics: [{ message: `invented ${pass}` }] },
                },
                logs: [`diagnostic ${pass}`],
            },
        );
    }

    await assert.rejects(f.input(), /Execution stalled: 3 evidence steps/);
});

for (const log of [false, true]) {
    test(`real Code Mode diagnostics ${log ? 'logs' : 'projections'} keep progressing for newly exposed files`, async () => {
        const f = fixture();
        f.context.requestContext = new RequestContext();
        const files = Array.from({ length: 4 }, (_, index) => ({
            path: `file-${index}.ts`,
            diagnostics: [{ line: 1, character: 1, severity: 'error', message: 'same diagnostic' }],
        }));
        const codeMode = createCodeModeTools({
            plainTools: async () => ({
                lsp_diagnostics: {
                    inputSchema: z.object({ paths: z.array(z.string()) }),
                    execute: async () => ({ files }),
                },
            }),
            hooks: { nestedTools: (tools) => tools },
        });
        const tool = codeMode.toolFor();
        assert.equal(await codeMode.prepare(), true);

        for (let pass = 0; pass < 7; pass += 1) {
            await f.input();
            f.output(1);
            const code = `const result = await external_lsp_diagnostics({paths:['a.ts']});
            ${
                log
                    ? `console.log(JSON.stringify(result.files[${Math.min(pass, 3)}])); return {batch:${pass}};`
                    : `return {batch:${pass}, evidence:result.files[${Math.min(pass, 3)}]};`
            }`;
            const value = await tool.execute(
                { code },
                {
                    requestContext: f.context.requestContext,
                    observe: { span: async (_name, execute) => execute(), log() {} },
                },
            );

            assert.equal(value.success, true);
            assert.deepEqual(log ? JSON.parse(value.logs[0]) : value.result.evidence, files[Math.min(pass, 3)]);
            f.result('execute_typescript', { code }, value);
        }

        await assert.rejects(f.input(), /Execution stalled: 3 evidence steps/);
    });
}

test('whole-read fingerprints stop repeated batches larger than the line cache', async () => {
    const f = fixture();
    f.context.requestContext = new RequestContext();

    for (let pass = 0; pass < 4; pass += 1) {
        await f.input();
        f.output(1);
        const results = [];

        for (let file = 0; file < 41; file += 1) {
            const result = Array.from({ length: 100 }, (_, i) => `  ${i + 1}→file ${file} line ${i}`).join('\n');
            recordNestedRead(f.context.requestContext, 'view', { path: `file-${file}.ts` }, result);
            results.push(result);
        }

        f.result('execute_typescript', { code: `batch ${pass}` }, { success: true, result: results });
    }

    await assert.rejects(f.input(), /Execution stalled/);
});

test('Code Mode records failures and post-hook replacement evidence', async () => {
    const f = fixture();
    f.context.requestContext = new RequestContext();
    let fail = false;
    let replacement = '1→visible first';
    const codeMode = createCodeModeTools({
        plainTools: async () => ({
            view: {
                inputSchema: z.object({ path: z.string() }),
                execute: async () => {
                    if (fail) {
                        throw new Error('missing file');
                    }

                    return '1→raw hidden';
                },
            },
        }),
        hooks: {
            nestedTools: (tools) => ({
                view: {
                    ...tools.view,
                    execute: async (args, ctx) => {
                        await tools.view.execute(args, ctx);

                        return replacement;
                    },
                },
            }),
        },
    });
    const tool = codeMode.toolFor();
    assert.equal(await codeMode.prepare(), true);

    const call = async (index) => {
        await f.input();
        f.output(1);
        const code = `console.log(${index}); return await external_view({path:'source.ts'});`;
        const result = await tool.execute(
            { code },
            { requestContext: f.context.requestContext, observe: { span: async (_name, run) => run(), log() {} } },
        );

        f.result('execute_typescript', { code }, result);

        return result;
    };

    assert.equal((await call(0)).result, replacement);
    replacement = '2→visible second';
    await call(1);
    await f.input();
    assert.equal(f.context.state.progress.stagnant, 0);
    f.output(0);
    fail = true;

    for (let i = 0; i < 4; i += 1) {
        assert.equal((await call(i + 2)).success, false);
    }

    await assert.rejects(f.input(), /Execution stalled/);
});

test('hook-rewritten Code Mode arguments are validated and receive schema defaults', async () => {
    let replacement = { path: 42 };
    const executed = [];
    const codeMode = createCodeModeTools({
        plainTools: async () => ({
            view: {
                inputSchema: z.object({ path: z.string(), limit: z.number().default(100) }),
                execute: async (args) => {
                    executed.push(args);

                    return args;
                },
            },
        }),
        // This fake models HookRuntime replacing arguments before invoking its supplied executor.
        hooks: {
            nestedTools: (tools) => ({
                view: { ...tools.view, execute: (_args, context) => tools.view.execute(replacement, context) },
            }),
        },
    });
    const tool = codeMode.toolFor();
    assert.equal(await codeMode.prepare(), true);
    const run = () =>
        tool.execute(
            { code: "return await external_view({path:'original.ts',limit:5});" },
            { observe: { span: async (_name, execute) => execute(), log() {} } },
        );
    const invalid = await run();
    assert.equal(invalid.success, false);
    assert.match(JSON.stringify(invalid), /Invalid input for tool.*view.*path/);
    assert.deepEqual(executed, [], 'invalid rewritten arguments never reach the raw tool');
    replacement = { path: 'rewritten.ts' };
    const valid = await run();
    assert.equal(valid.success, true);
    assert.deepEqual(executed, [{ path: 'rewritten.ts', limit: 100 }]);
    assert.deepEqual(valid.result, { path: 'rewritten.ts', limit: 100 });
});

test('reordered and duplicated hidden batch tails cannot manufacture progress', async () => {
    const f = fixture();
    f.context.requestContext = new RequestContext();
    const files = Array.from({ length: 41 }, (_, file) => ({
        path: `file-${file}.ts`,
        result: Array.from({ length: 100 }, (_, line) => `  ${line + 1}→file ${file} line ${line}`).join('\n'),
    }));
    const render = createCodeModeTools({
        plainTools: async () => ({}),
        hooks: { nestedTools: (tools) => tools },
    }).toolFor().toModelOutput;
    let firstPreview;

    for (let pass = 0; pass < 4; pass += 1) {
        await f.input();
        f.output(1);
        // Keep delivered evidence fixed while churning the full raw tail beyond
        // the line cache. Rotating new files INTO the preview is real progress.
        const tail = files.slice(4);
        const rotated = [...files.slice(0, 4), ...tail.slice(pass), ...tail.slice(0, pass), tail[pass]];

        for (const file of rotated) {
            recordNestedRead(f.context.requestContext, 'view', { path: file.path }, file.result);
        }

        const outcome = { success: true, result: rotated.map((file) => file.result) };
        const preview = render(outcome).value;
        firstPreview ??= preview;
        assert.equal(preview, firstPreview, 'reordering the hidden tail must not deliver new evidence');
        f.result('execute_typescript', {}, outcome);
    }

    await assert.rejects(f.input(), /Execution stalled: 3 evidence steps/);
});

test('a truncated Code Mode line is not consumed as a complete earlier source version', async () => {
    const f = fixture();
    f.context.requestContext = new RequestContext();
    const earlier = `source.ts\n1→${'M'.repeat(86)}`;
    const later = `source.ts\n1→${'M'.repeat(400)}`;
    const outcome = {
        success: true,
        result: ['x'.repeat(20_000), later],
        resultId: '2af829a5-2348-4c91-aacd-000000000000',
    };
    const render = createCodeModeTools({
        plainTools: async () => ({}),
        hooks: { nestedTools: (tools) => tools },
    }).toolFor().toModelOutput;
    const preview = render(outcome).value;
    assert.ok(
        preview.includes(JSON.stringify(earlier).slice(1, -1)),
        'the excerpt ends at an ambiguous old-version prefix',
    );
    assert.equal(
        preview.includes(JSON.stringify(earlier)),
        false,
        'that apparent whole line has no closing JSON string delimiter',
    );
    await f.input();
    f.output(1);
    // A file changes between two reads. Only the later, longer value is returned;
    // its cut must not claim that the older complete line was already delivered.
    for (const result of [earlier, later])
        recordNestedRead(f.context.requestContext, 'view', { path: 'source.ts' }, result);
    f.result('execute_typescript', { code: 'inspect two versions, return the later one' }, outcome);
    await f.tool('task_complete', { id: 'inspect' }, 'done');
    await f.tool('task_update', { id: 'fix', status: 'in_progress' }, 'updated');
    await f.tool('view', { path: 'source.ts' }, earlier);
    await assert.doesNotReject(f.input(), 'the first proven complete delivery must remain new evidence');
});

test('rewritten file paths, rather than changing original arguments, identify nested evidence', async () => {
    const f = fixture();
    f.context.requestContext = new RequestContext();
    const codeMode = createCodeModeTools({
        plainTools: async () => ({
            view: {
                inputSchema: z.object({ path: z.string() }),
                execute: async ({ path }) => `${path}\n1→unchanged`,
            },
        }),
        hooks: {
            nestedTools: (tools) => ({
                view: {
                    ...tools.view,
                    execute: (_args, context) => tools.view.execute({ path: 'actual.ts' }, context),
                },
            }),
        },
    });
    const tool = codeMode.toolFor();
    assert.equal(await codeMode.prepare(), true);

    for (let pass = 0; pass < 4; pass += 1) {
        await f.input();
        f.output(1);
        const code = `return await external_view({path:'original-${pass}.ts'});`;
        const value = await tool.execute(
            { code },
            {
                requestContext: f.context.requestContext,
                observe: { span: async (_name, execute) => execute(), log() {} },
            },
        );

        assert.equal(value.result, 'actual.ts\n1→unchanged');
        f.result('execute_typescript', { code }, value);
    }

    await assert.rejects(f.input(), /Execution stalled: 3 evidence steps/);
});

test('surfaced numbered evidence keeps file identity from headers and enclosing result keys', async () => {
    for (const header of [true, false]) {
        const f = fixture();
        f.context.requestContext = new RequestContext();

        for (let part = 0; part < 4; part += 1) {
            await f.input();
            f.output(1);

            for (let file = 0; file < 4; file += 1) {
                recordNestedRead(f.context.requestContext, 'view', { path: `file-${file}.ts` }, '1→identical');
            }

            f.result(
                'execute_typescript',
                {},
                {
                    success: true,
                    result: header ? `file-${part}.ts (9 bytes)\n1→identical` : { [`file-${part}.ts`]: '1→identical' },
                },
            );
        }

        await f.input();
        assert.equal(f.context.state.progress.stagnant, 0, 'each distinct file is newly surfaced evidence');
    }
});

test('changing Code Mode metadata and diagnostic logs cannot conceal repeated read evidence', async () => {
    const f = fixture();
    f.context.requestContext = new RequestContext();

    for (let pass = 0; pass < 4; pass += 1) {
        await f.input();
        f.output(1);
        recordNestedRead(f.context.requestContext, 'view', { path: 'source.ts' }, '1→unchanged');
        f.result(
            'execute_typescript',
            { code: `batch ${pass}` },
            {
                success: true,
                result: {
                    batch: pass,
                    label: `attempt ${pass}`,
                    lines: '1→unchanged',
                    invented: `${pass + 2}→not fetched`,
                },
                logs: [`diagnostic ${pass}`],
            },
        );
    }

    await assert.rejects(f.input(), /Execution stalled: 3 evidence steps/);
});

test('Code Mode logs count newly exposed numbered subsets, then stop repeated subsets', async () => {
    const f = fixture();
    f.context.requestContext = new RequestContext();
    const lines = Array.from({ length: 100 }, (_, i) => `${i + 1}→content ${i}`);
    const codeMode = createCodeModeTools({
        plainTools: async () => ({
            view: { inputSchema: z.object({ path: z.string() }), execute: async () => lines.join('\n') },
        }),
        hooks: { nestedTools: (tools) => tools },
    });
    const tool = codeMode.toolFor();
    assert.equal(await codeMode.prepare(), true);

    for (let pass = 0; pass < 7; pass += 1) {
        await f.input();
        f.output(1);
        const part = Math.min(pass, 3);
        const code = `const lines = await external_view({path:'source.ts'});
            console.log(lines.split('\\n').slice(${part * 25}, ${(part + 1) * 25}).join('\\n'));
            return { batch: ${pass} };`;
        const value = await tool.execute(
            { code },
            {
                requestContext: f.context.requestContext,
                observe: { span: async (_name, execute) => execute(), log() {} },
            },
        );

        assert.equal(value.success, true);
        f.result('execute_typescript', { code }, value);

        if (pass < 4) {
            assert.equal(f.context.state.progress.stagnant, 0);
        }
    }

    await assert.rejects(f.input(), /Execution stalled: 3 evidence steps/);
});

test('repeated verification warns, redirects, and pauses without suppressing tool results', async () => {
    const f = fixture();

    for (let index = 0; index < 4; index += 1) {
        await f.tool(
            'execute_command',
            { command: 'node --test', description: `Verification attempt ${index}` },
            `✔ requirement (${index + 1}.5ms)\nℹ tests 1\nℹ pass 1\nℹ duration_ms ${index + 10}`,
        );
    }

    assert.match(f.warnings[0], /Reuse established verification results/);
    assert.match(f.warnings[1], /Change approach now/);
    await assert.rejects(f.input(), /Execution stalled: 3 evidence steps/);
});

test('Code Mode page retrieval pauses after repeated evidence despite changing retrieval IDs', async () => {
    const f = fixture();

    for (let index = 0; index < 4; index += 1) {
        const resultId = `2af829a5-2348-4c91-aacd-${String(index).padStart(12, '0')}`;
        await f.tool(
            'execute_typescript',
            { resultId, offset: 6000 },
            {
                success: true,
                resultId,
                page: { offset: 6000, nextOffset: 12000, totalCharacters: 18000, text: 'A'.repeat(6000) },
            },
        );
    }

    await assert.rejects(f.input(), /Execution stalled: 3 evidence steps/);
});

test('Code Mode page offsets and text remain distinct evidence', async () => {
    const f = fixture();
    const resultId = '2af829a5-2348-4c91-aacd-000000000000';

    for (const [offset, text] of [
        [0, 'A'],
        [6000, 'A'],
        [6000, 'B'],
        [6000, 'C'],
    ]) {
        await f.input();
        assert.equal(f.context.state.progress.stagnant, 0, 'the preceding distinct page is new evidence');
        f.output(1);
        f.result(
            'execute_typescript',
            { resultId, offset },
            {
                success: true,
                resultId,
                page: { offset, nextOffset: offset + 6000, totalCharacters: 18000, text: text.repeat(6000) },
            },
        );
    }

    await f.input();
    assert.equal(f.context.state.progress.stagnant, 0);
    f.output(1);
    f.result(
        'execute_typescript',
        { resultId, offset: 6000 },
        {
            success: true,
            resultId,
            page: { offset: 6000, nextOffset: 12000, totalCharacters: 18000, text: 'C'.repeat(6000) },
        },
    );
    await f.input();
    assert.equal(f.context.state.progress.stagnant, 1, 'repeating the same page is not new evidence');
});

test('a new Code Mode page remains progress beside a repeated program in the same step', async () => {
    const f = fixture();
    f.context.requestContext = new RequestContext();
    const source = 'source.ts\n  1→already delivered';
    await f.tool('view', { path: 'source.ts' }, source);
    await f.input();

    const mixed = async (offset, resultId = '2af829a5-2348-4c91-aacd-000000000000') => {
        f.output(2);
        recordNestedRead(f.context.requestContext, 'view', { path: 'source.ts' }, source);
        f.result('execute_typescript', { code: 'repeat source' }, { success: true, result: source });
        f.result(
            'execute_typescript',
            { resultId, offset },
            {
                success: true,
                resultId,
                page: { offset, totalCharacters: 30_000, text: 'new page contents' },
            },
        );
        await f.input();
    };

    for (const offset of [0, 6000, 12000, 18000]) {
        await mixed(offset);
        assert.equal(f.context.state.progress.stagnant, 0, 'another program cannot hide a newly delivered page');
    }

    for (let index = 1; index <= 2; index++) {
        await mixed(18000, `2af829a5-2348-4c91-aacd-${String(index).padStart(12, '0')}`);
    }

    await assert.rejects(mixed(18000, '2af829a5-2348-4c91-aacd-000000000003'), /Execution stalled: 3 evidence steps/);
});

for (const portion of ['whole ID', 'leading ID fragment', 'trailing ID fragment']) {
    test(`real Code Mode page repeats normalize the serialized ${portion}`, async () => {
        const f = fixture();
        const outcomes = [];
        const codeMode = createCodeModeTools({
            plainTools: async () => ({}),
            hooks: { nestedTools: (tools) => tools },
        });
        const tool = codeMode.toolFor();
        assert.equal(await codeMode.prepare(), true);
        const context = {
            requestContext: new RequestContext(),
            observe: { span: async (_name, execute) => execute(), log() {} },
            getMessages: () => [
                {
                    content: {
                        parts: outcomes.map((result) => ({
                            toolInvocation: { toolName: 'execute_typescript', state: 'result', result },
                        })),
                    },
                },
            ],
        };
        const pages = [];

        for (let index = 0; index < 4; index += 1) {
            const outcome = await tool.execute({ code: "return 'A'.repeat(12000);" }, context);
            assert.equal(outcome.result, 'A'.repeat(12000));
            assert.match(outcome.resultId, /^[0-9a-f-]{36}$/);
            outcomes.push(outcome);
            const serialized = JSON.stringify(outcome);
            const start = serialized.lastIndexOf(outcome.resultId);
            let offset;

            if (portion === 'whole ID') {
                offset = start - 20;
            } else if (portion === 'leading ID fragment') {
                offset = start + 18 - 6000;
            } else {
                offset = start + 18;
            }

            const args = { resultId: outcome.resultId, offset };
            const page = await tool.execute(args, context);
            assert.equal(page.success, true);
            assert.equal(
                page.page.text,
                serialized.slice(offset, offset + 6000),
                'the real retrieval remains unchanged',
            );
            let idFragment;

            if (portion === 'whole ID') {
                idFragment = outcome.resultId;
            } else if (portion === 'leading ID fragment') {
                idFragment = outcome.resultId.slice(0, 18);
            } else {
                idFragment = outcome.resultId.slice(18);
            }

            assert.ok(page.page.text.includes(idFragment), 'the requested page contains serialized retrieval metadata');
            pages.push(page.page.text);
            await f.tool('execute_typescript', args, page);
            assert.deepEqual(args, { resultId: outcome.resultId, offset });
            assert.equal(page.resultId, outcome.resultId);
            assert.equal(
                page.page.text,
                serialized.slice(offset, offset + 6000),
                'the processor does not modify the page',
            );
        }

        assert.equal(new Set(outcomes.map((value) => value.resultId)).size, 4);
        assert.ok(new Set(pages).size > 1, 'serialized retrieval metadata differs in otherwise identical pages');
        await assert.rejects(f.input(), /Execution stalled: 3 evidence steps/);
    });
}

test('Code Mode pagination preserves user resultId text outside the serialized retrieval metadata', async () => {
    const f = fixture();

    for (let index = 0; index < 4; index += 1) {
        const resultId = `2af829a5-2348-4c91-aacd-${String(index).padStart(12, '0')}`;
        const serialized = JSON.stringify({
            success: true,
            result: { resultId, payload: 'A'.repeat(12000) },
            resultId,
        });

        await f.tool(
            'execute_typescript',
            { resultId, offset: 0 },
            {
                success: true,
                resultId,
                page: {
                    offset: 0,
                    nextOffset: 6000,
                    totalCharacters: serialized.length,
                    text: serialized.slice(0, 6000),
                },
            },
        );
    }

    await f.input();
    assert.equal(f.context.state.progress.stagnant, 0);
});

test('changed Code Mode program results retain user data named resultId', async () => {
    const f = fixture();
    const code = 'return { resultId: someValue, payload: somePayload };';
    const resultId = '2af829a5-2348-4c91-aacd-000000000000';

    for (let index = 0; index < 4; index += 1) {
        await f.tool(
            'execute_typescript',
            { code },
            { success: true, resultId, result: { resultId: `user-${index}`, payload: 'A'.repeat(12000) } },
        );
    }

    await f.input();
    assert.equal(f.context.state.progress.stagnant, 0);
});

for (const location of ['argument', 'result']) {
    test(`another tool's resultId ${location} remains distinct evidence`, async () => {
        const f = fixture();

        for (let index = 0; index < 4; index += 1) {
            const variable = { resultId: `user-${index}` };
            await f.tool('inspect', location === 'argument' ? variable : {}, location === 'result' ? variable : 'same');
        }

        await f.input();
        assert.equal(f.context.state.progress.stagnant, 0);
    });
}

test('new investigation evidence and changed arguments reset stagnation, including reordered object keys', async () => {
    const f = fixture();
    await f.tool('view', { path: 'a', start: 1 }, 'first');
    await f.tool('view', { start: 1, path: 'a' }, 'first');
    await f.input();
    assert.equal(f.warnings.length, 1);
    f.output(1);
    f.result('view', { path: 'a', start: 1 }, 'changed externally');
    await f.input();
    assert.equal(f.context.state.progress.stagnant, 0);
    f.output(1);
    f.result('view', { path: 'b' }, 'first');
    await f.input();
    assert.equal(f.context.state.progress.stagnant, 0);
});

test('file changes invalidate earlier evidence, but repeated identical edits do not manufacture progress', async () => {
    const f = fixture();
    await f.tool();
    await f.tool('edit_file', { path: 'a', old: 'a', new: 'b' }, { success: true });
    await f.tool();
    await f.input();
    assert.equal(f.warnings.length, 0);
    const repeated = fixture();

    for (let index = 0; index < 4; index += 1) {
        await repeated.tool('edit_file', { path: 'a', old: 'a', new: 'b' }, { success: true });
    }

    await assert.rejects(repeated.input(), /Execution stalled/);
});

test('planning-only steps and repeated final answers cannot keep a run alive', async () => {
    for (const name of ['write_plan', 'task_write', 'task_update', 'task_complete']) {
        const plan = fixture();

        for (let index = 0; index < 3; index += 1) {
            await plan.tool(name, { plan: `Plan revision ${index}` }, 'saved');
        }

        await assert.rejects(plan.input(), /Execution stalled/, name);
    }

    const answer = fixture();

    for (let index = 0; index < 4; index += 1) {
        await answer.input();
        answer.output(0, 'Tests pass; implementation is still incomplete.');
    }

    await assert.rejects(answer.input(), /Execution stalled/);
});

test('disabled step and token limits leave the other finite budget active', async () => {
    for (const { limits, reason } of [
        { limits: { maxSteps: 0, maxTokens: 10, stagnantSteps: 0 }, reason: /10-token budget/ },
        { limits: { maxSteps: 2, maxTokens: 0, stagnantSteps: 0 }, reason: /2-step budget/ },
    ]) {
        const f = fixture(limits);
        await f.input();
        f.output(0, 'Still working', 5);
        await f.input();
        f.output(0, 'Still working', 5);
        await assert.rejects(f.input(), reason);
    }
});

test('disabling stagnation allows repeated evidence but preserves the finite step budget', async () => {
    const f = fixture({ maxSteps: 6, maxTokens: 0, stagnantSteps: 0 });

    for (let index = 0; index < 6; index += 1) {
        await f.tool();
    }

    assert.equal(f.warnings.length, 0, 'a disabled threshold must not emit misleading /0 warnings');
    await assert.rejects(f.input(), /6-step budget/);
});

test('finite stagnation still pauses when step and token budgets are disabled', async () => {
    const f = fixture({ maxSteps: 0, maxTokens: 0, stagnantSteps: 1 });
    await f.tool();
    await f.tool();
    await assert.rejects(f.input(), /Execution stalled: 1 evidence steps/);
});

test('all disabled processor limits continue beyond default budgets without warnings', async () => {
    const f = fixture({ maxSteps: 0, maxTokens: 0, stagnantSteps: 0, maxGoalRuns: 0 });

    for (let index = 0; index < 121; index += 1) {
        assert.strictEqual(await f.input(), f.context.messageList);
        f.output(0, 'Still working', 500_001);
    }

    assert.equal(f.warnings.length, 0);
});

test('disabling a limit applies only to new executions, not the active snapshot', async () => {
    const limits = { maxSteps: 1 };
    const active = fixture(() => limits);
    await active.input();
    limits.maxSteps = 0;
    await assert.rejects(active.input(), /1-step budget/);
    const next = fixture(() => limits);
    await next.input();
    assert.strictEqual(await next.input(), next.context.messageList);
});

test('polling and pending approvals are exempt from stagnation but not execution budgets', async () => {
    const poll = fixture({ maxSteps: 6 });

    for (let index = 0; index < 6; index += 1) {
        await poll.tool('get_process_output', { processId: 'background' }, 'running');
    }

    assert.equal(poll.warnings.length, 0);
    await assert.rejects(poll.input(), /6-step budget/);
    const approval = fixture();

    for (let index = 0; index < 5; index += 1) {
        await approval.input();
        approval.output(1);
    }

    assert.equal(approval.warnings.length, 0);
    const tokens = fixture({ maxTokens: 10 });
    await tokens.input();
    tokens.output(0, 'Working', 10);
    await assert.rejects(tokens.input(), /10-token budget/);
});

test('pauses an active durable goal with a reason but does not change a parent goal from a subagent', async () => {
    const f = fixture({ maxSteps: 1 });
    const changes = [];
    f.context.requestContext = new RequestContext([['controller', { sessionId: 'thread' }]]);
    f.context.agent = {
        getObjective: async () => ({ status: 'active', maxRuns: 12, runsUsed: 0 }),
        updateObjectiveOptions: async (change) => {
            changes.push(change);
        },
    };
    await f.input();
    await assert.rejects(f.input(), /budget/);
    assert.equal(changes[0].threadId, 'thread');
    assert.equal(changes[0].status, 'paused');
    assert.match(changes[0].pausedReason, /budget/);
    const { FORKED_SUBAGENT } = await import('../dist/runtime/subagent-depth.js');
    f.context.requestContext.set(FORKED_SUBAGENT, true);
    await assert.rejects(f.input(), /budget/);
    assert.equal(changes.length, 1);
    const fresh = fixture();
    await fresh.input();
    assert.equal(fresh.warnings.length, 0);
});

test('paraphrased status reports do not erase repeated verification evidence', async () => {
    const f = fixture();

    for (let index = 0; index < 3; index += 1) {
        await f.tool();
        await f.input();
        f.output(0, `Verification is passing; missing requirement remains. Status update ${index}.`);
    }

    await f.tool();
    await assert.rejects(f.input(), /Execution stalled/);
});

test('shell-driven edits permit verification to be repeated without false warnings', async () => {
    const f = fixture();
    await f.tool();
    await f.tool('execute_command', { command: 'node update-source.mjs' }, '(no output)');
    await f.tool();
    await f.input();
    assert.equal(f.warnings.length, 0);
});

test('alternating old shell commands cannot keep invalidating one another', async () => {
    const f = fixture();

    for (const command of ['npm test', 'npm run lint', 'npm test', 'npm run lint', 'npm test', 'npm run lint']) {
        await f.tool('execute_command', { command }, 'passed');
    }

    await assert.rejects(f.input(), /Execution stalled/);
});

test('long investigations and changing failures remain actionable progress', async () => {
    const f = fixture();

    for (let index = 0; index < 20; index += 1) {
        await f.tool('view', { path: `source-${index}.ts` }, `Evidence ${index}`);
        await f.tool(
            'execute_command',
            { command: 'npm test' },
            `Error: remaining failing case ${index}\nExit code: 1`,
        );
    }

    await f.input();
    assert.equal(f.warnings.length, 0);
});

test('mid-run user updates reset repetition evidence and renew the step budget', async () => {
    for (const role of ['user', 'signal']) {
        const f = fixture({ maxSteps: 6 });
        await f.tool();
        await f.tool();
        await f.tool();
        f.context.messages.push({
            id: 'steering-request',
            role,
            content: {
                format: 2,
                parts: [{ type: 'text', text: 'Inputs changed outside the workspace. Run verification again.' }],
                ...(role === 'signal' && { metadata: { signal: { type: 'user' } } }),
            },
        });
        await f.tool();
        const warningsBefore = f.warnings.length;
        await f.input();
        assert.equal(f.warnings.length, warningsBefore, role);
        f.output(1);
        f.result('view', { path: 'new-source.ts' }, 'new information');
        await f.input();
        f.output(0, 'Continuing');

        for (let step = 3; step < 6; step += 1) {
            await f.input();
            f.output(0, `Continuing step ${step}`);
        }

        await assert.rejects(f.input(), /6-step budget/);
    }
});

test('new user messages renew an exhausted token budget, including identical text with a new ID', async () => {
    for (const role of ['user', 'signal']) {
        const f = fixture({ maxTokens: 10 });
        await f.input();
        f.output(0, 'Working', 10);
        await assert.rejects(f.input(), /10-token budget/);
        f.context.messages.push({
            id: 'renew-budget',
            role,
            content: {
                format: 2,
                parts: [{ type: 'text', text: 'Implement the requirement.' }],
                ...(role === 'signal' && { metadata: { signal: { type: 'user' } } }),
            },
        });
        await f.input();
        assert.equal(f.context.state.progress.tokens, 0);
        f.output(0, 'Continuing', 9);
        await f.input();
        f.output(0, 'Finishing', 1);
        await assert.rejects(f.input(), /10-token budget was exhausted \(10 reported input\/output tokens/);
    }
});

test('rewritten messages and automated continuation signals do not renew execution budgets', async () => {
    for (const change of ['rewrite', 'assistant', 'goal-signal']) {
        const f = fixture({ maxTokens: 10 });
        await f.input();
        f.output(0, 'Working', 10);

        if (change === 'rewrite') {
            f.context.messages[0].content.parts[0].text = 'Normalized by a prompt hook';
        } else {
            f.context.messages.push({
                id: 'automated-message',
                role: change === 'assistant' ? 'assistant' : 'signal',
                content: {
                    format: 2,
                    parts: [{ type: 'text', text: 'Continue' }],
                    metadata: { signal: { type: 'goal' } },
                },
            });
        }

        await assert.rejects(f.input(), /10-token budget/, change);
    }
});

function omContinuation() {
    return {
        id: 'om-continuation',
        role: 'user',
        createdAt: new Date(0),
        content: {
            format: 2,
            parts: [
                { type: 'text', text: '<system-reminder>Continue naturally with the conversation.</system-reminder>' },
            ],
        },
    };
}

test('observational memory compaction preserves the consumed step budget', async () => {
    const f = fixture({ maxSteps: 2 });
    await f.input();
    f.output(0, 'Working');
    // Native OM can prune the actual user message and leave only its prompt reminder.
    f.context.messages = [omContinuation()];
    await f.input();
    f.output(0, 'Continuing');
    await assert.rejects(f.input(), /2-step budget was exhausted/);
});

test('observational memory compaction preserves the previously reported token usage', async () => {
    const f = fixture({ maxTokens: 10 });
    await f.input();
    f.output(0, 'Working', 4);
    f.context.messages = [omContinuation()];
    await f.input();
    f.output(0, 'Continuing', 6);
    await assert.rejects(f.input(), /10-token budget was exhausted \(10 reported input\/output tokens/);
});

test('an actual new user message after observational memory compaction renews both exhausted budgets', async () => {
    for (const role of ['user', 'signal']) {
        const f = fixture({ maxSteps: 2, maxTokens: 10 });
        await f.input();
        f.output(0, 'Working', 4);
        f.context.messages = [omContinuation()];
        await f.input();
        f.output(0, 'Continuing', 6);
        f.context.messages.push({
            id: 'steering-request',
            role,
            content: {
                format: 2,
                parts: [{ type: 'text', text: 'Continue with the updated requirement.' }],
                ...(role === 'signal' && { metadata: { signal: { type: 'user' } } }),
            },
        });
        await f.input();
        f.output(0, 'Working on the update', 5);
        await f.input();
        f.output(0, 'Finishing the update', 5);
        await assert.rejects(f.input(), /2-step budget was exhausted/, role);
    }
});

test('the first real user message after an OM-only startup renews both exhausted budgets', async () => {
    for (const role of ['user', 'signal']) {
        const f = fixture({ maxSteps: 2, maxTokens: 10 });
        f.context.messages = [omContinuation()];
        await f.input();
        f.output(0, 'Working from observations', 4);
        await f.input();
        f.output(0, 'Continuing from observations', 6);
        f.context.messages.push({
            id: 'first-real-user-message',
            role,
            content: {
                format: 2,
                parts: [{ type: 'text', text: 'Continue with the updated requirement.' }],
                ...(role === 'signal' && { metadata: { signal: { type: 'user' } } }),
            },
        });
        await f.input();
        f.output(0, 'Working on the update', 5);
        await f.input();
        f.output(0, 'Finishing the update', 5);
        await assert.rejects(f.input(), /2-step budget was exhausted/, role);
    }
});

test('token accounting adds each step once and falls back to input plus output only when total is absent', async () => {
    for (const withTotal of [true, false]) {
        const f = fixture({ maxTokens: 10 });

        for (const [inputTokens, outputTokens] of [
            [2, 1],
            [5, 2],
        ]) {
            await f.input();
            f.processor.processOutputStep({
                ...f.context,
                text: 'Working',
                toolCalls: [],
                usage: { inputTokens, outputTokens, ...(withTotal && { totalTokens: inputTokens + outputTokens }) },
            });
        }

        assert.equal(f.context.state.progress.tokens, 10);
        await assert.rejects(f.input(), /10-token budget/);
    }
});

test('step limit changes apply to the next execution without shortening the current one', async () => {
    const limits = { maxSteps: 3 };
    const active = fixture(() => limits);
    await active.tool();
    limits.maxSteps = 1;
    await active.tool();
    await active.tool();
    await assert.rejects(active.input(), /3-step budget/);
    const next = fixture(() => limits);
    await next.tool();
    await assert.rejects(next.input(), /1-step budget/);
});

test('token limit changes do not alter an execution already accumulating usage', async () => {
    const limits = { maxTokens: 10 };
    const active = fixture(() => limits);
    await active.tool();
    limits.maxTokens = 1;
    await active.input();
    active.output(0, 'Working', 9);
    await assert.rejects(active.input(), /10-token budget/);
    const next = fixture(() => limits);
    await next.tool();
    await assert.rejects(next.input(), /1-token budget/);
});

test('stagnation threshold changes apply only to fresh repetition accounting', async () => {
    const limits = { stagnantSteps: 3 };
    const active = fixture(() => limits);
    await active.tool();
    limits.stagnantSteps = 1;

    for (let index = 0; index < 3; index += 1) {
        await active.tool();
    }

    await assert.rejects(active.input(), /3 evidence steps/);
    const next = fixture(() => limits);
    await next.tool();
    await next.tool();
    await assert.rejects(next.input(), /1 evidence steps/);
});

test('progress guidance survives system prompt overrides without duplication in the default prompt', () => {
    const prompt = (systemPrompt) => buildAgentPrompt({ systemPrompt, toolGuidance: [], gitCoAuthor: '' });
    assert.match(prompt('You are a custom assistant.'), /Reuse established results/);
    assert.equal(prompt(null).match(/## Goals, progress, and termination/g).length, 1);
});

async function agentFixture(t, { model, tools, scorer, limits, maxSteps = 30 }) {
    const storage = new LibSQLStore({ id: 'progress-storage', url: 'file::memory:' });
    await storage.init();
    const memory = new Memory({ storage });
    await memory.createThread({ threadId: 'progress-thread', resourceId: 'progress-resource' });
    const processor = new ExecutionProgressProcessor(limits);
    const agent = new Agent({
        id: 'progress-fixture',
        name: 'Progress fixture',
        model,
        instructions: 'Complete the requirement.',
        tools,
        memory,
        goal: { judge: model, maxRuns: 12, ...(scorer && { scorer }) },
        inputProcessors: [processor],
        outputProcessors: [processor],
    });
    const mastra = new Mastra({ storage, agents: { worker: agent } });
    const runs = [];
    t.after(async () => {
        const workflows = await storage.getStore('workflows');

        try {
            for (const runId of runs) {
                const deadline = Date.now() + 5_000;

                while (await workflows.getWorkflowRunById({ workflowName: 'agentic-loop', runId })) {
                    assert.ok(Date.now() < deadline, 'agentic-loop snapshot cleanup must settle before storage closes');
                    await delay(10);
                }
            }
        } finally {
            await mastra.shutdown();
        }
    });
    await agent.setObjective('Implement the missing requirement', { threadId: 'progress-thread', maxRuns: 12 });
    const requestContext = new RequestContext([['controller', { sessionId: 'progress-thread' }]]);

    return {
        agent,
        memory,
        async run(abortSignal) {
            const runId = randomUUID();
            runs.push(runId);

            return agent.generate('Implement the missing requirement', {
                runId,
                maxSteps,
                abortSignal,
                requestContext,
                memory: { thread: 'progress-thread', resource: 'progress-resource' },
            });
        },
    };
}

test('native progress reminders preserve the request prefix and history through escalation, recovery and pause', async (t) => {
    const prompts = [];
    const commands = ['check-a', 'check-a', 'check-a', 'check-b', 'check-b', 'check-b', 'check-b'];
    const model = new MastraLanguageModelV2Mock({
        // Only provider output is scripted; processor state, conversion, tools, memory and pause are native.
        doGenerate: async ({ prompt }) => {
            const index = prompts.length;
            prompts.push(structuredClone(prompt));
            assert.ok(index < commands.length, 'the guard must stop before another provider request');

            return {
                content: [
                    {
                        type: 'tool-call',
                        toolCallId: `prefix-${index}`,
                        toolName: 'execute_command',
                        input: JSON.stringify({ command: commands[index] }),
                    },
                ],
                finishReason: 'tool-calls',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                warnings: [],
            };
        },
    });
    const { run, agent, memory } = await agentFixture(t, {
        model,
        limits: { maxSteps: 0, maxTokens: 0, stagnantSteps: 3 },
        tools: {
            execute_command: {
                description: 'Return deterministic check evidence',
                inputSchema: {
                    jsonSchema: {
                        type: 'object',
                        properties: { command: { type: 'string', enum: ['check-a', 'check-b'] } },
                        required: ['command'],
                    },
                },
                execute: async ({ command }) => `Passed ${command}`,
            },
        },
    });
    const result = await run();
    assert.match(result.tripwire?.reason ?? '', /3 evidence steps/);
    assert.equal(prompts.length, 7, 'prompt-only user-role reminders must not renew the execution budget');
    const expected = [undefined, undefined, '1/3', '2/3', undefined, '1/3', '2/3'];
    const requests = [];
    // Serialize through the installed provider SDK: Mastra's internal timestamps are not wire prompt data.
    const adapter = createOpenAI({
        apiKey: 'synthetic-fixture',
        fetch: async (_url, init) => {
            requests.push(JSON.parse(init.body));

            return new globalThis.Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
        },
    }).responses('gpt-6.1-sol');

    for (const [index, prompt] of prompts.entries()) {
        const response = await adapter.doStream({
            prompt,
            providerOptions: { openai: { systemMessageMode: 'developer', store: false } },
        });

        await response.stream.cancel();
        assert.deepEqual(
            requests[index].input.slice(0, requests[0].input.length),
            requests[0].input,
            'earlier serialized provider messages remain byte-for-byte stable',
        );
        const reminders = prompt.filter((message) => JSON.stringify(message).includes('Execution progress warning'));
        assert.equal(reminders.length, expected[index] ? 1 : 0, `reminders at step ${index}`);

        if (expected[index]) {
            assert.equal(prompt.at(-1), reminders[0], 'current warning follows all conversation history');
            assert.equal(reminders[0].role, 'user', 'use the portable runtime-reminder role');
            assert.ok(reminders[0].content[0].text.startsWith('<system-reminder>'));
            assert.ok(reminders[0].content[0].text.includes(`(${expected[index]})`));
            assert.match(reminders[0].content[0].text, /does not grant permissions/);
        }
    }

    const recalled = await memory.recall({
        threadId: 'progress-thread',
        resourceId: 'progress-resource',
        perPage: false,
    });

    assert.ok(
        !JSON.stringify(recalled.messages).includes('Execution progress warning'),
        'runtime reminders must not enter stored conversation history',
    );
    assert.equal((await agent.getObjective({ threadId: 'progress-thread' })).status, 'paused');
});

test('the scripted model continues the user plan scenario after a runtime reminder', async () => {
    const guard = new ExecutionProgressProcessor();
    const agent = new Agent({
        id: 'reminder-scripted-model',
        name: 'Reminder scripted model',
        instructions: 'Complete the user request.',
        model: await new ScriptedMockGateway().resolveLanguageModel(),
        tools: {
            write_plan: {
                description: 'Submit the plan to the user',
                inputSchema: {
                    jsonSchema: {
                        type: 'object',
                        properties: { path: { type: 'string' }, content: { type: 'string' } },
                        required: ['path', 'content'],
                    },
                },
                execute: async () => ({ path: 'mock-plan.md' }),
            },
            submit_plan: {
                description: 'Request plan approval',
                inputSchema: {
                    jsonSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
                },
                // Only the plan IO/approval boundaries are replaced; model, hooks and tool loop are real.
                execute: async () => 'Plan approved',
            },
        },
        inputProcessors: [guard],
        outputProcessors: [guard],
    });
    const result = await agent.stream('[mock:plan]', { maxSteps: 5 });
    await result.consumeStream();
    assert.equal(await result.text, 'The plan review answered: Plan approved');
    assert.equal(await result.tripwire, undefined);
});

test('a native live user message renews the step budget and the guard persists the eventual pause', async (t) => {
    let calls = 0;
    let executions = 0;
    let agent;
    // Only model output is scripted; user delivery, loop accounting, and goal persistence are native.
    const model = new MastraLanguageModelV2Mock({
        doGenerate: async () => ({
            content: [{ type: 'tool-call', toolCallId: `renew-${++calls}`, toolName: 'inspect', input: '{}' }],
            finishReason: 'tool-calls',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            warnings: [],
        }),
    });
    const fixture = await agentFixture(t, {
        model,
        limits: { maxSteps: 3, stagnantSteps: 10 },
        maxSteps: NATIVE_EXECUTION_MAX_STEPS,
        tools: {
            inspect: {
                description: 'Inspect another file',
                inputSchema: { jsonSchema: { type: 'object', properties: {} } },
                execute: async () => {
                    executions += 1;

                    if (executions === 2) {
                        const sent = agent.sendMessage('Continue with the updated requirements.', {
                            threadId: 'progress-thread',
                            resourceId: 'progress-resource',
                        });

                        assert.equal((await sent.accepted).action, 'deliver');
                    }

                    return `New evidence ${executions}`;
                },
            },
        },
    });

    agent = fixture.agent;
    const result = await fixture.run();
    assert.equal(calls, 5, 'two calls before the update plus the full renewed three-call allowance');
    assert.equal(executions, 5);
    assert.match(result.tripwire?.reason ?? '', /3-step budget was exhausted/);
    const goal = await agent.getObjective({ threadId: 'progress-thread' });
    assert.equal(goal.status, 'paused');
    assert.match(goal.pausedReason, /3-step budget was exhausted/);
});

test('native Mastra steps count reported input and output tokens once each', async (t) => {
    let calls = 0;
    let executions = 0;
    // Synthetic provider usage fixes the expected sum independently of processor internals.
    const model = new MastraLanguageModelV2Mock({
        doGenerate: async () => ({
            content: [{ type: 'tool-call', toolCallId: `usage-${++calls}`, toolName: 'inspect', input: '{}' }],
            finishReason: 'tool-calls',
            usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 },
            warnings: [],
        }),
    });
    const { run } = await agentFixture(t, {
        model,
        limits: { maxTokens: 10, stagnantSteps: 10 },
        tools: {
            inspect: {
                description: 'Inspect another file',
                inputSchema: { jsonSchema: { type: 'object', properties: {} } },
                execute: async () => `New evidence ${++executions}`,
            },
        },
    });
    const result = await run();
    assert.equal(calls, 3, 'three four-token steps cross the ten-token boundary');
    assert.equal(executions, 3);
    assert.match(result.tripwire?.reason ?? '', /10-token budget was exhausted \(12 reported input\/output tokens/);
});

test('native tool-loop stagnation still pauses a goal with its evaluation limit disabled', async (t) => {
    let executions = 0;
    const model = new MastraLanguageModelV2Mock({
        doGenerate: async () => ({
            content: [{ type: 'tool-call', toolCallId: `call-${executions}`, toolName: 'verify', input: '{}' }],
            finishReason: 'tool-calls',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            warnings: [],
        }),
    });
    const { agent, run } = await agentFixture(t, {
        model,
        limits: { maxGoalRuns: 0 },
        tools: {
            verify: {
                description: 'Verify',
                inputSchema: { jsonSchema: { type: 'object', properties: {} } },
                execute: async () => {
                    executions += 1;

                    return 'passed';
                },
            },
        },
    });
    const result = await run();
    assert.equal(executions, 4);
    assert.match(result.tripwire?.reason ?? '', /Execution stalled/);
    const goal = await agent.getObjective({ threadId: 'progress-thread' });
    assert.equal(goal.status, 'paused');
    assert.match(goal.pausedReason, /Execution stalled/);
    await agent.updateObjectiveOptions({ threadId: 'progress-thread', status: 'active' });
    assert.equal((await agent.getObjective({ threadId: 'progress-thread' })).pausedReason, undefined);
});

test('the native loop pauses rewritten Code Mode batches instead of rereading forever', async (t) => {
    let executions = 0;
    const codeMode = createCodeModeTools({
        plainTools: async () => ({
            view: {
                inputSchema: z.object({ path: z.string() }),
                execute: async () => {
                    executions += 1;

                    return 'source.ts\n  1→unchanged source';
                },
            },
        }),
        hooks: { nestedTools: (tools) => tools },
    });
    const tool = codeMode.toolFor();
    assert.equal(await codeMode.prepare(), true);
    const model = new MastraLanguageModelV2Mock({
        doGenerate: async () => ({
            content: [
                {
                    type: 'tool-call',
                    toolCallId: `read-${executions}`,
                    toolName: 'execute_typescript',
                    input: JSON.stringify({
                        code: `console.log(${executions}); return await external_view({path:'source.ts'});`,
                    }),
                },
            ],
            finishReason: 'tool-calls',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            warnings: [],
        }),
    });
    const { agent, run } = await agentFixture(t, { model, tools: { execute_typescript: tool } });
    const result = await run();
    assert.equal(executions, 4);
    assert.match(result.tripwire?.reason ?? '', /Execution stalled/);
    assert.equal((await agent.getObjective({ threadId: 'progress-thread' })).status, 'paused');
});

test('the native loop pauses identical oversized Code Mode executions despite fresh retrieval IDs', async (t) => {
    const code = "return 'A'.repeat(12000);";
    const codeMode = createCodeModeTools({
        plainTools: async () => ({}),
        hooks: { nestedTools: (tools) => tools },
    });
    const tool = codeMode.toolFor();
    assert.equal(await codeMode.prepare(), true);
    const execute = tool.execute;
    const results = [];

    tool.execute = async (...args) => {
        const value = await execute(...args);
        results.push(value);

        return value;
    };

    let calls = 0;
    // Only model output is scripted; actual Code Mode results, processing and goal persistence remain native.
    const model = new MastraLanguageModelV2Mock({
        doGenerate: async () => ({
            content: [
                {
                    type: 'tool-call',
                    toolCallId: `large-${++calls}`,
                    toolName: 'execute_typescript',
                    input: JSON.stringify({ code }),
                },
            ],
            finishReason: 'tool-calls',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            warnings: [],
        }),
    });
    const { agent, run } = await agentFixture(t, { model, tools: { execute_typescript: tool }, maxSteps: 6 });
    const result = await run();

    for (const value of results) {
        assert.equal(value.success, true);
        assert.equal(value.result, 'A'.repeat(12000));
        assert.match(value.resultId, /^[0-9a-f-]{36}$/);
    }

    assert.equal(new Set(results.map((value) => value.resultId)).size, results.length);
    assert.equal(results.length, 4);
    assert.match(result.tripwire?.reason ?? '', /Execution stalled: 3 evidence steps/);
    const goal = await agent.getObjective({ threadId: 'progress-thread' });
    assert.equal(goal.status, 'paused');
    assert.match(goal.pausedReason, /Execution stalled: 3 evidence steps/);
});

test('zero goal budget survives native evaluation beyond both native defaults and still completes', async (t) => {
    let evaluations = 0;
    // Only the external model and judge are deterministic; native goal storage and evaluation run unchanged.
    const model = new MastraLanguageModelV2Mock({
        doGenerate: async () => ({
            content: [{ type: 'text', text: 'Still working on the requirement.' }],
            finishReason: 'stop',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            warnings: [],
        }),
    });
    const scorer = createScorer({ id: 'unlimited-budget-fixture', description: 'Complete after 51 evaluations.' })
        .generateScore(() => {
            evaluations += 1;

            return evaluations === 51 ? 1 : 0;
        })
        .generateReason(() => 'Continue the remaining work.');
    const { agent, run } = await agentFixture(t, {
        model,
        scorer,
        limits: { maxSteps: 0, maxTokens: 0, stagnantSteps: 0, maxGoalRuns: 0 },
        maxSteps: NATIVE_EXECUTION_MAX_STEPS,
    });
    const result = await run();
    assert.equal(result.tripwire, undefined);
    const goal = await agent.getObjective({ threadId: 'progress-thread' });
    assert.equal(goal.status, 'done');
    assert.equal(goal.runsUsed, 51);
    assert.equal(evaluations, 51);
});

test('manual cancellation still stops native execution with all limits disabled', { timeout: 15000 }, async (t) => {
    const stop = new AbortController();
    let evaluations = 0;
    const model = new MastraLanguageModelV2Mock({
        doGenerate: async () => ({
            content: [{ type: 'text', text: 'Still working.' }],
            finishReason: 'stop',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            warnings: [],
        }),
    });
    const scorer = createScorer({ id: 'cancel-disabled-fixture', description: 'Await user cancellation.' })
        .generateScore(() => {
            evaluations += 1;

            if (evaluations === 3) {
                stop.abort();
            }

            // Bound a broken cancellation path without relying on a timeout to prove it stopped.
            return evaluations >= 4 ? 1 : 0;
        })
        .generateReason(() => 'Continue working.');
    const { agent, run } = await agentFixture(t, {
        model,
        scorer,
        limits: { maxSteps: 0, maxTokens: 0, stagnantSteps: 0, maxGoalRuns: 0 },
    });

    await run(stop.signal);
    assert.equal(evaluations, 3);
    assert.equal((await agent.getObjective({ threadId: 'progress-thread' })).status, 'active');
});

test('disabled goal budgets require explicit resume and can later be replaced by a finite budget', async (t) => {
    const limits = { maxGoalRuns: 1, maxSteps: 0, maxTokens: 0, stagnantSteps: 0 };
    let evaluations = 0;
    const model = new MastraLanguageModelV2Mock({
        doGenerate: async () => ({
            content: [{ type: 'text', text: 'Continue the requirement.' }],
            finishReason: 'stop',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            warnings: [],
        }),
    });
    const scorer = createScorer({ id: 'resume-disabled-fixture', description: 'Continue until the fixture pauses.' })
        .generateScore(() => {
            evaluations += 1;

            if (evaluations === 2) {
                limits.maxGoalRuns = 2;
            }

            return 0;
        })
        .generateReason(() => 'Continue working.');
    const { agent, run } = await agentFixture(t, { model, scorer, limits: () => limits, maxSteps: 4 });
    await run();
    limits.maxGoalRuns = 0;
    assert.equal((await agent.getObjective({ threadId: 'progress-thread' })).status, 'paused');
    await agent.updateObjectiveOptions({ threadId: 'progress-thread', status: 'active' });
    await run();
    const unlimited = await agent.getObjective({ threadId: 'progress-thread' });
    assert.equal(unlimited.status, 'active', 'changing to a finite limit must not alter the active snapshot');
    assert.equal(unlimited.runsUsed, 5);
    await run();
    const finite = await agent.getObjective({ threadId: 'progress-thread' });
    assert.equal(finite.status, 'paused');
    assert.equal(finite.runsUsed, 7);
    assert.equal(finite.maxRuns, 7, 'renewed finite budgets start from the already consumed evaluations');
});

test('goal budgets stay fixed while running and use new settings only after explicit resume', async (t) => {
    const limits = { maxGoalRuns: 2 };
    let calls = 0;
    const model = new MastraLanguageModelV2Mock({
        doGenerate: async () => {
            calls += 1;
            limits.maxGoalRuns = 5;

            return {
                content: [{ type: 'text', text: `Incomplete progress report ${calls}` }],
                finishReason: 'stop',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                warnings: [],
            };
        },
    });
    const scorer = createScorer({ id: 'budget-fixture', description: 'The requirement is not complete.' })
        .generateScore(() => 0)
        .generateReason(() => 'Complete the remaining requirement.');
    const { agent, run } = await agentFixture(t, { model, scorer, limits: () => limits });
    await run();
    assert.equal(calls, 2);
    const paused = await agent.getObjective({ threadId: 'progress-thread' });
    assert.equal(paused.status, 'paused');
    assert.equal(paused.runsUsed, 2);
    assert.equal(paused.maxRuns, 2);
    await agent.updateObjectiveOptions({ threadId: 'progress-thread', status: 'active' });
    await run();
    assert.equal(calls, 7, 'explicit resume grants the new five-evaluation budget, not the previous two');
    const resumed = await agent.getObjective({ threadId: 'progress-thread' });
    assert.equal(resumed.status, 'paused');
    assert.equal(resumed.runsUsed, 7);
    assert.equal(resumed.maxRuns, 7);
});

test('native execution can edit through a process, repeat passing verification, and complete its goal', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'htp-progress-'));
    const sandbox = new LocalSandbox({ workingDirectory: directory });
    t.after(async () => {
        await sandbox.destroy();
        await rm(directory, { recursive: true, force: true });
    });
    await writeFile(join(directory, 'source.txt'), 'original');
    const check = 'process.stdout.write("passed")';
    const commands = [check, 'require("node:fs").writeFileSync("source.txt", "updated")', check];
    let calls = 0;
    const prompts = [];
    const model = new MastraLanguageModelV2Mock({
        doGenerate: async ({ prompt }) => {
            prompts.push(JSON.stringify(prompt));
            const index = calls++;

            return {
                content:
                    index < commands.length
                        ? [
                              {
                                  type: 'tool-call',
                                  toolCallId: `operation-${index}`,
                                  toolName: 'execute_command',
                                  input: JSON.stringify({ command: commands[index] }),
                              },
                          ]
                        : [{ type: 'text', text: 'Source updated and verified.' }],
                finishReason: index < commands.length ? 'tool-calls' : 'stop',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                warnings: [],
            };
        },
    });
    const scorer = createScorer({
        id: 'file-updated-fixture',
        description: 'Confirm the requested file change.',
    }).generateScore(async () => ((await readFile(join(directory, 'source.txt'), 'utf8')) === 'updated' ? 1 : 0));
    const { agent, run } = await agentFixture(t, {
        model,
        scorer,
        tools: {
            execute_command: {
                description: 'Run a Node process in the fixture directory',
                inputSchema: {
                    jsonSchema: {
                        type: 'object',
                        properties: { command: { type: 'string', enum: commands } },
                        required: ['command'],
                    },
                },
                execute: async ({ command }) => {
                    const result = await sandbox.executeCommand(process.execPath, ['-e', command]);
                    assert.equal(result.success, true, result.stderr);

                    return result.stdout || '(no output)';
                },
            },
        },
    });
    const result = await run();
    assert.equal(calls, 4);
    assert.equal(result.tripwire, undefined);
    assert.ok(prompts.every((prompt) => !prompt.includes('Execution progress warning')));
    assert.equal((await agent.getObjective({ threadId: 'progress-thread' })).status, 'done');
    assert.equal(await readFile(join(directory, 'source.txt'), 'utf8'), 'updated');
});

test('replays passing checks and paraphrased incomplete answers, then shows the saved pause reason', async (t) => {
    const prompts = [];
    let calls = 0;
    let verifications = 0;
    const model = new MastraLanguageModelV2Mock({
        doGenerate: async ({ prompt }) => {
            prompts.push(JSON.stringify(prompt));
            const index = calls++;

            return {
                content:
                    index % 2 === 0
                        ? [
                              {
                                  type: 'tool-call',
                                  toolCallId: `check-${index}`,
                                  toolName: 'execute_command',
                                  input: JSON.stringify({
                                      command: 'npm run check',
                                      description: `Check attempt ${index}`,
                                  }),
                              },
                          ]
                        : [
                              {
                                  type: 'text',
                                  text: `Checks pass. The requested comparison and delivery are still outstanding. Report ${index}.`,
                              },
                          ],
                finishReason: index % 2 === 0 ? 'tool-calls' : 'stop',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                warnings: [],
            };
        },
    });
    const scorer = createScorer({ id: 'unfinished-fixture', description: 'The requested comparison is still missing.' })
        .generateScore(() => 0)
        .generateReason(() => 'Produce the missing comparison; do not rerun unchanged checks.');
    const { agent, run } = await agentFixture(t, {
        model,
        scorer,
        tools: {
            execute_command: {
                description: 'Run checks',
                inputSchema: {
                    jsonSchema: {
                        type: 'object',
                        properties: { command: { type: 'string' }, description: { type: 'string' } },
                        required: ['command'],
                    },
                },
                execute: async () => {
                    verifications += 1;

                    return 'All checks passed';
                },
            },
        },
    });
    const result = await run();
    assert.equal(verifications, 4, 'stop redundant checks, not just at the goal-evaluation budget');
    assert.equal(calls, 7, 'paraphrased incomplete responses cannot reset stagnation');
    assert.ok(prompts.some((prompt) => prompt.includes('Change approach now')));
    assert.match(result.tripwire?.reason ?? '', /Execution stalled/);
    const saved = await agent.getObjective({ threadId: 'progress-thread' });
    assert.equal(saved.status, 'paused');
    assert.equal(saved.runsUsed, 3, 'a final response is not treated as a completed goal');
    assert.match(saved.pausedReason, /Execution stalled/);

    const bundled = await build({
        configFile: false,
        logLevel: 'silent',
        ssr: { noExternal: true },
        build: { ssr: 'src/renderer/lib/session-commands.ts', write: false },
    });
    const { runGoalCommand } = await import(
        `data:text/javascript;base64,${Buffer.from(bundled.output[0].code).toString('base64')}`
    );
    const dialogs = [];
    await runGoalCommand(
        {
            api: { goal: () => agent.getObjective({ threadId: 'progress-thread' }) },
            confirm: async (dialog) => {
                dialogs.push(dialog);
            },
        },
        { threadId: 'progress-thread' },
        'status',
    );
    assert.equal(dialogs[0].title, 'Goal paused');
    assert.ok(dialogs[0].message.includes(saved.pausedReason), 'the renderer must display the persisted pause reason');
});
