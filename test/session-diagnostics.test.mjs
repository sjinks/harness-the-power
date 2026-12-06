import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { SpanType } from '@mastra/core/observability';
import { exportSessionDiagnostics } from '../dist/runtime/session-diagnostics.js';

const instant = new Date('2026-01-01T00:00:00.000Z');
const traceId = '1'.repeat(32);
const rootSpanId = '1'.repeat(16);

function message(id, index, role, parts, threadId = 'root') {
    return {
        id,
        threadId,
        resourceId: 'workspace',
        role,
        createdAt: new Date(instant.getTime() + index),
        content: { format: 2, parts, metadata: { persisted: true } },
    };
}

async function fixture(t) {
    const directory = await mkdtemp(join(tmpdir(), 'htp-diagnostics-'));
    const storage = new LibSQLStore({ id: 'diagnostic-fixture', url: 'file::memory:' });
    await storage.init();
    t.after(async () => {
        await storage.close();
        await rm(directory, { recursive: true, force: true });
    });
    const memoryApi = new Memory({ storage });
    for (const [threadId, metadata] of [
        ['root', { currentModelId: 'mock/scripted', htpRouterTurns: [{ route: 'main' }], usage: { tokens: 10 } }],
        ['fork', { forkedSubagent: true, parentThreadId: 'root' }],
        ['unrelated', { sensitive: 'UNRELATED_SESSION_CONTENT' }],
    ]) {
        await memoryApi.createThread({ threadId, resourceId: 'workspace', metadata });
    }
    await memoryApi.createThread({ threadId: 'traced-child', resourceId: 'child-resource' });
    const memory = await storage.getStore('memory');
    const observability = await storage.getStore('observability');
    const state = await storage.getStore('threadState');
    const workspacePath = join(directory, 'workspace');
    await mkdir(workspacePath);
    const attachment = join(workspacePath, 'attached.bin');
    await writeFile(attachment, Buffer.from([0, 255, 15]));
    const outside = join(directory, 'excluded-settings.json');
    await writeFile(outside, 'DO_NOT_EXPORT_SETTINGS_CONTENT');
    const messages = [
        message('user', 0, 'user', [
            { type: 'text', text: 'Inspect the source' },
            {
                type: 'file',
                mediaType: 'application/octet-stream',
                filename: 'inline.bin',
                url: 'data:application/octet-stream;base64,AP8P',
            },
            { type: 'file', mediaType: 'application/octet-stream', url: pathToFileURL(attachment).href },
            { type: 'file', mediaType: 'text/plain', url: 'https://example.invalid/external.txt' },
            { type: 'file', mediaType: 'text/plain', url: './missing.txt' },
            { type: 'file', mediaType: 'text/plain', url: pathToFileURL(outside).href },
        ]),
        message('tool-only', 1, 'assistant', [
            {
                type: 'tool-invocation',
                toolInvocation: {
                    state: 'result',
                    toolCallId: 'call-1',
                    toolName: 'read_file',
                    args: { path: 'source.ts' },
                    result: { isError: true, error: 'Fixture tool failure' },
                },
            },
        ]),
        message('answer', 2, 'assistant', [
            { type: 'reasoning', text: 'Persisted reasoning' },
            { type: 'text', text: 'The tool failed.' },
        ]),
    ];
    await memory.saveMessages({ messages: [...messages].reverse() });
    await memory.saveMessages({
        messages: [
            message('fork-message', 3, 'assistant', [{ type: 'text', text: 'Fork findings' }], 'fork'),
            message('unrelated-message', 4, 'user', [{ type: 'text', text: 'UNRELATED_SESSION_CONTENT' }], 'unrelated'),
        ],
    });
    await memory.saveMessages({
        messages: [
            {
                ...message(
                    'child-message',
                    3,
                    'assistant',
                    [{ type: 'text', text: 'Traced findings' }],
                    'traced-child',
                ),
                resourceId: 'child-resource',
            },
        ],
    });
    const compaction = await memory.initializeObservationalMemory({
        threadId: 'root',
        resourceId: 'workspace',
        scope: 'thread',
        config: {},
    });
    await memory.updateActiveObservations({
        id: compaction.id,
        observations: 'Persisted compacted summary',
        tokenCount: 7,
        lastObservedAt: instant,
    });
    await state.setState({
        threadId: 'root',
        type: 'task',
        value: [{ id: 'task-1', content: 'Fix the issue', status: 'in_progress', activeForm: 'Fixing' }],
    });
    await state.setState({
        threadId: 'root',
        type: 'goal',
        value: { objective: 'Fix the issue', status: 'paused', pausedReason: 'Tool failed', runsUsed: 1 },
    });
    await state.setState({ threadId: 'root', type: 'htp:goal-progress', value: { criterion: 'task-1' } });
    const span = async (spanId, properties = {}) =>
        observability.createSpan({
            span: {
                traceId,
                spanId,
                name: 'Fixture span',
                spanType: SpanType.AGENT_RUN,
                isEvent: false,
                startedAt: instant,
                endedAt: new Date(instant.getTime() + 10),
                threadId: 'root',
                resourceId: 'workspace',
                ...properties,
            },
        });
    await span(rootSpanId);
    await span('2'.repeat(16), {
        parentSpanId: rootSpanId,
        spanType: SpanType.MODEL_INFERENCE,
        input: [
            { role: 'system', content: 'Actual historical system prompt' },
            { role: 'user', content: 'Original model request' },
        ],
        output: { toolCallId: 'call-1', arguments: { path: 'source.ts' } },
        error: { message: 'Recorded provider failure' },
        attributes: { tools: [{ name: 'read_file', parameters: { type: 'object' } }], usage: { totalTokens: 17 } },
    });
    await span('3'.repeat(16), {
        parentSpanId: rootSpanId,
        threadId: 'traced-child',
        resourceId: 'child-resource',
        input: 'Subagent assignment',
        output: 'Subagent result',
    });
    await observability.createSpan({
        span: {
            traceId: '9'.repeat(32),
            spanId: '9'.repeat(16),
            name: 'UNRELATED_TRACE_CONTENT',
            spanType: SpanType.AGENT_RUN,
            isEvent: false,
            threadId: 'unrelated',
            resourceId: 'workspace',
            startedAt: instant,
            endedAt: instant,
        },
    });
    const options = {
        storage,
        mastra: { observability: { flush: async () => undefined } },
        appVersion: 'test-version',
        threadId: 'root',
        workspace: { path: workspacePath, resourceId: 'workspace', controllerId: 'controller' },
        tracingEnabled: true,
        isRunning: async () => false,
        // The current-context boundary is deliberately different from persisted history and historical inputs.
        retainedContext: async () => ({
            scope: 'memory',
            capturedAt: instant.toISOString(),
            messages: [{ role: 'assistant', content: 'Current retained summary only' }],
            otherThreadsContext: 'UNRELATED_CONTEXT_CONTENT',
        }),
    };
    return { options, storage, memory, observability, directory, attachment, messages, span };
}

test('portable diagnostics preserve native history, structured failures, traces, state and available attachment bytes', async (t) => {
    const f = await fixture(t);
    const bundle = await exportSessionDiagnostics(f.options);
    assert.equal(bundle.format, 'htp-session-diagnostics');
    assert.equal(bundle.version, 1);
    assert.equal(bundle.appVersion, 'test-version');
    const root = bundle.sessions.find((session) => session.threadId === 'root');
    const stored = await f.memory.listMessages({
        threadId: 'root',
        resourceId: 'workspace',
        perPage: false,
        orderBy: { field: 'createdAt', direction: 'ASC' },
    });
    assert.deepEqual(root.messages, stored.messages);
    assert.deepEqual(
        root.messages.map((message) => message.id),
        ['user', 'tool-only', 'answer'],
    );
    assert.deepEqual(root.messages[1].content.parts[0].toolInvocation.result, {
        isError: true,
        error: 'Fixture tool failure',
    });
    assert.equal(root.messages[2].content.parts[0].text, 'Persisted reasoning');
    assert.equal(root.threadState.goal.pausedReason, 'Tool failed');
    assert.equal(root.threadState.task[0].id, 'task-1');
    assert.equal(root.compaction.activeObservations, 'Persisted compacted summary');
    assert.equal(root.retainedContext.messages[0].content, 'Current retained summary only');
    assert.equal(root.thread.metadata.currentModelId, 'mock/scripted');
    assert.equal(root.thread.metadata.usage.tokens, 10);
    const recorded = bundle.traces
        .flatMap((trace) => trace.spans)
        .find((span) => span.spanType === SpanType.MODEL_INFERENCE);
    assert.equal(recorded.input[0].content, 'Actual historical system prompt');
    assert.equal(recorded.attributes.tools[0].name, 'read_file');
    assert.equal(recorded.attributes.usage.totalTokens, 17);
    assert.equal(recorded.error.message, 'Recorded provider failure');
    assert.deepEqual(
        bundle.assets.map((asset) => asset.status),
        ['embedded', 'embedded', 'external', 'missing', 'missing'],
    );
    for (const asset of bundle.assets.filter((asset) => asset.status === 'embedded')) {
        assert.deepEqual(Buffer.from(asset.data, 'base64'), Buffer.from([0, 255, 15]));
    }
    const copy = join(f.directory, 'portable.json');
    await writeFile(copy, JSON.stringify(bundle));
    await f.memory.deleteThread({ threadId: 'root' });
    await rm(f.attachment);
    const portable = JSON.parse(await readFile(copy, 'utf8'));
    assert.equal(portable.sessions[0].messages[1].content.parts[0].toolInvocation.toolCallId, 'call-1');
    assert.equal(portable.assets[1].data, 'AP8P', 'attachment bytes remain available without the original file');
});

test('only verified fork and traced descendant sessions are included, never unrelated sessions or traces', async (t) => {
    const f = await fixture(t);
    const bundle = await exportSessionDiagnostics(f.options);
    assert.deepEqual(bundle.sessions.map((session) => session.threadId).sort(), ['fork', 'root', 'traced-child']);
    const fork = bundle.sessions.find((session) => session.threadId === 'fork');
    assert.equal(fork.parentThreadId, 'root');
    assert.equal(fork.relationship, 'fork');
    const traced = bundle.sessions.find((session) => session.threadId === 'traced-child');
    assert.equal(traced.parentThreadId, 'root');
    assert.equal(traced.relationship, 'trace-descendant');
    assert.ok(
        !bundle.completeness.some((issue) => issue.code === 'no-recorded-traces' && issue.threadId === 'traced-child'),
    );
    assert.equal(traced.messages[0].content.parts[0].text, 'Traced findings');
    const serialized = JSON.stringify(bundle);
    assert.doesNotMatch(
        serialized,
        /UNRELATED_SESSION_CONTENT|UNRELATED_TRACE_CONTENT|UNRELATED_CONTEXT_CONTENT|DO_NOT_EXPORT_SETTINGS_CONTENT/,
    );
    assert.ok(bundle.completeness.some((issue) => issue.code === 'cross-thread-context-omitted'));
});

test('attachment decoding preserves empty and inline bytes while explicitly marking malformed data', async (t) => {
    const f = await fixture(t);
    await f.memory.saveMessages({
        messages: [
            message('attachment-boundaries', 8, 'user', [
                { type: 'file', mediaType: 'application/octet-stream', url: 'data:application/octet-stream;base64,' },
                {
                    type: 'file',
                    mediaType: 'application/octet-stream',
                    url: 'data:application/octet-stream;base64,invalid???',
                },
                { type: 'file', mediaType: 'application/octet-stream', data: 'AP8P' },
                { type: 'file', mediaType: 'text/plain', url: 'data:text/plain,hello%20world' },
            ]),
        ],
    });
    const bundle = await exportSessionDiagnostics(f.options);
    const assets = bundle.assets.filter((asset) => asset.messageId === 'attachment-boundaries');
    assert.deepEqual(
        assets.map((asset) => asset.status),
        ['embedded', 'missing', 'embedded', 'embedded'],
    );
    assert.equal(assets[0].data, '');
    assert.equal(assets[1].data, undefined);
    assert.deepEqual(Buffer.from(assets[2].data, 'base64'), Buffer.from([0, 255, 15]));
    assert.equal(Buffer.from(assets[3].data, 'base64').toString('utf8'), 'hello world');
});

test('attachment references cannot copy application stores even when the workspace contains them', async (t) => {
    const f = await fixture(t);
    const bundle = await exportSessionDiagnostics({
        ...f.options,
        workspace: { ...f.options.workspace, path: f.directory },
        excludedAttachmentRoots: [f.directory],
    });
    const protectedAsset = bundle.assets.find((asset) => asset.source?.endsWith('excluded-settings.json'));
    assert.equal(protectedAsset.status, 'missing');
    assert.equal(protectedAsset.data, undefined);
    assert.match(protectedAsset.reason, /protected application stores/);
});

test('disabled tracing, missing historical payloads and a running turn are explicitly reported without losing history', async (t) => {
    const f = await fixture(t);
    await f.span('4'.repeat(16), { parentSpanId: rootSpanId, spanType: SpanType.MODEL_INFERENCE });
    const states = [true, false];
    const bundle = await exportSessionDiagnostics({
        ...f.options,
        tracingEnabled: false,
        isRunning: async () => states.shift(),
    });
    assert.equal(bundle.runningAtStart, true);
    assert.equal(bundle.runningAtEnd, false);
    assert.equal(bundle.sessions[0].messages.length, 3);
    assert.ok(bundle.traces.length > 0, 'disabling tracing must not hide previously recorded traces');
    for (const code of [
        'tracing-disabled',
        'missing-model-input',
        'missing-model-output',
        'unavailable-tool-definitions',
        'running-turn',
        'unrecorded-events',
        'unavailable-attachment',
    ]) {
        assert.ok(
            bundle.completeness.some((issue) => issue.code === code),
            code,
        );
    }
});

test('sessions without recorded traces still export full history and an explicit absence report', async (t) => {
    const f = await fixture(t);
    await f.observability.batchDeleteTraces({ traceIds: [traceId, '9'.repeat(32)] });
    const bundle = await exportSessionDiagnostics({ ...f.options, tracingEnabled: false });
    assert.deepEqual(bundle.traces, []);
    assert.equal(bundle.sessions[0].messages.length, 3);
    assert.ok(bundle.completeness.some((issue) => issue.code === 'no-recorded-traces' && issue.threadId === 'root'));
    assert.ok(bundle.completeness.some((issue) => issue.code === 'tracing-disabled'));
});

test('unavailable trace payloads are marked incomplete, but history-read failures fail the export', async (t) => {
    const f = await fixture(t);
    t.mock.method(f.observability, 'getBranch', async () => null);
    const partial = await exportSessionDiagnostics(f.options);
    assert.ok(partial.completeness.some((issue) => issue.code === 'missing-trace'));
    assert.equal(partial.sessions[0].messages.length, 3);
    t.mock.method(f.memory, 'listMessages', async () => {
        throw new Error('History unavailable');
    });
    await assert.rejects(exportSessionDiagnostics(f.options), /History unavailable/);
});

test('export rejects a session outside the requested workspace before reading its messages', async (t) => {
    const f = await fixture(t);
    await assert.rejects(
        exportSessionDiagnostics({
            ...f.options,
            workspace: { ...f.options.workspace, resourceId: 'other-workspace' },
        }),
        { status: 404 },
    );
});
