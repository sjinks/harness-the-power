import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import fs, { link, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createClient } from '@libsql/client';
import { RuntimeStorage } from '../dist/runtime/storage.js';
import { Memory } from '@mastra/memory';
import { SpanType } from '@mastra/core/observability';
import { TABLE_SPANS } from '@mastra/core/storage';
import { LibSQLStore } from '@mastra/libsql';
import { exportSessionDiagnostics, initializeDiagnosticAttachmentRoot } from '../dist/runtime/session-diagnostics.js';
import { startRuntime } from './helpers/runtime.mjs';

const instant = new Date('2026-01-01T00:00:00.000Z');
const traceId = '1'.repeat(32);
const rootSpanId = '1'.repeat(16);

test(
    'a locked telemetry database does not hold up conversation deletion or workspace opening',
    { timeout: 60000 },
    async (t) => {
        const home = await mkdtemp(join(tmpdir(), 'htp-telemetry-home-'));
        t.after(() => rm(home, { recursive: true, force: true }));
        const runtime = await startRuntime({ env: { HOME: home, COPILOT_HOME: join(home, '.copilot') } });
        const primary = createClient({ url: pathToFileURL(join(runtime.dataDir, 'htp.db')).href });
        const telemetry = createClient({ url: pathToFileURL(join(runtime.dataDir, 'htp-telemetry.db')).href });
        t.after(async () => {
            primary.close();
            telemetry.close();
            await runtime.stop();
        });
        const workspacePath = join(runtime.dataDir, 'reopen-workspace');
        await mkdir(workspacePath);
        const session = await runtime.call('POST', '/htp/sessions', { modelId: 'mock/scripted' });
        const lock = await telemetry.transaction('write');
        const queued = async () =>
            (
                await primary.execute({
                    sql: 'SELECT threadId FROM htp_trace_deletions WHERE threadId = ?',
                    args: [session.id],
                })
            ).rows.length;

        try {
            const deleted = await Promise.race([
                runtime.call('DELETE', `/htp/sessions/${session.id}`, undefined, { raw: true }),
                delay(3000, { status: 'blocked by telemetry cleanup' }, { ref: false }),
            ]);

            assert.equal(deleted.status, 200);
            assert.deepEqual(deleted.body, { ok: true });
            const opened = await Promise.race([
                runtime.call('POST', '/htp/workspaces/open', { path: workspacePath, backgroundMcp: true }),
                delay(3000, null, { ref: false }),
            ]);

            assert.equal(opened?.path, workspacePath);
            assert.equal(await queued(), 1, 'the deletion is durable while the worker waits on the lock');
        } finally {
            await lock.rollback();
        }

        for (let attempt = 0; attempt < 100 && (await queued()); attempt++) {
            await delay(25);
        }

        assert.equal(await queued(), 0, 'the worker drains the queue after the lock is released');
        const { rows } = await telemetry.execute(
            `EXPLAIN QUERY PLAN SELECT spanId FROM "${TABLE_SPANS}" WHERE traceId = 'parent' AND parentSpanId = 'span'`,
        );

        assert.match(rows[0].detail, /htp_trace_parent_idx \(traceId=\? AND parentSpanId=\?\)/u);
    },
);

test('existing databases can look up diagnostic trace pages without scanning unrelated spans', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'htp-diagnostic-index-'));
    const path = join(directory, 'diagnostics.db');
    const telemetryPath = join(directory, 'telemetry.db');
    const url = pathToFileURL(path).href;
    const legacy = new LibSQLStore({ id: 'legacy', url });
    const storage = new RuntimeStorage({ id: 'upgraded', path, telemetryPath });
    const client = createClient({ url: pathToFileURL(telemetryPath).href });
    t.after(async () => {
        await legacy.close();
        await storage.close();
        client.close();
        await rm(directory, { recursive: true, force: true });
    });
    await legacy.init();
    await legacy.close();
    await storage.init();

    // A query plan detects the full-table scan on even a tiny fixture without a timing threshold.
    const { rows } = await client.execute({
        sql: `EXPLAIN QUERY PLAN SELECT traceId, spanId FROM "${TABLE_SPANS}"
              WHERE threadId = ? AND resourceId = ?
              ORDER BY startedAt ASC, traceId ASC, spanId ASC
              LIMIT ? OFFSET ?`,
        args: ['root', 'workspace', 101, 100],
    });

    assert.equal(rows.length, 1, 'the lookup should require no separate sort');
    assert.match(rows[0].detail, /SEARCH .* USING COVERING INDEX/u);
});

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
    const storage = new RuntimeStorage({ id: 'diagnostic-fixture', path: join(directory, 'diagnostics.db') });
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
    const protect = async (path) => {
        const root = await initializeDiagnosticAttachmentRoot(path);
        t.after(async () => root.handle?.close());

        return root;
    };

    return { options, storage, memory, observability, directory, attachment, messages, span, protect };
}

test('portable diagnostics export persisted wire fingerprints separately from inference previews', async (t) => {
    const f = await fixture(t);
    const fingerprint = { bytes: 123, fingerprint: 'a'.repeat(64) };
    const request = {
        source: 'openai-responses-wire',
        version: 1,
        epoch: '00000000-0000-4000-8000-000000000000',
        sequence: 1,
        request: fingerprint,
        input: fingerprint,
        instructions: fingerprint,
        tools: fingerprint,
        settings: fingerprint,
        inputItems: 80,
    };

    await f.span('4'.repeat(16), {
        parentSpanId: '2'.repeat(16),
        spanType: SpanType.GENERIC,
        name: 'htp.responses-request',
        isEvent: true,
        output: request,
    });
    const bundle = await exportSessionDiagnostics(f.options);
    assert.equal(bundle.responsesRequests.length, 1);
    assert.deepEqual(bundle.responsesRequests[0], {
        traceId,
        spanId: '4'.repeat(16),
        parentSpanId: '2'.repeat(16),
        threadId: 'root',
        startedAt: instant.toISOString(),
        request,
    });
    assert.equal(bundle.promptCache.length, 1, 'wire events must not become overlapping inference usage rows');
});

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
    assert.equal(
        bundle.promptCache.find((row) => row.spanId === recorded.spanId)?.inputTokens,
        recorded.attributes.usage.inputTokens,
    );
    assert.doesNotMatch(
        JSON.stringify(bundle.promptCache),
        /Actual historical system prompt|Recorded provider failure/,
    );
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

test('deleting a conversation purges its trace branches, subagent traces and thread state', async (t) => {
    const f = await fixture(t);
    const forkTrace = '4'.repeat(32);
    const legacyForkTrace = '6'.repeat(32);
    const otherWorkspaceTrace = '7'.repeat(32);
    const memory = new Memory({ storage: f.storage });
    await memory.createThread({
        threadId: 'legacy-fork',
        resourceId: 'workspace',
        metadata: { parentThreadId: 'fork' },
    });
    await memory.createThread({
        threadId: 'other-workspace',
        resourceId: 'other-resource',
        metadata: { parentThreadId: 'root', forkedSubagent: true },
    });
    await f.span('4'.repeat(16), { traceId: forkTrace, threadId: 'fork' });
    await f.span('5'.repeat(16), { parentSpanId: '3'.repeat(16), threadId: null, resourceId: null });
    await f.span('6'.repeat(16), { traceId: legacyForkTrace, threadId: 'legacy-fork' });
    await f.span('7'.repeat(16), {
        traceId: otherWorkspaceTrace,
        threadId: 'other-workspace',
        resourceId: 'other-resource',
    });
    const bundle = await exportSessionDiagnostics(f.options);
    assert.deepEqual(bundle.traces.map((trace) => trace.traceId).sort(), [traceId, forkTrace, legacyForkTrace]);
    const state = await f.storage.getStore('threadState');
    await state.setState({ threadId: 'unrelated', type: 'goal', value: { objective: 'Keep this' } });

    await f.memory.deleteThread({ threadId: 'traced-child' });
    await f.storage.flushDeletedTelemetry();
    const remaining = await f.observability.getTrace({ traceId });
    assert.deepEqual(remaining.spans.map(({ spanId }) => spanId).sort(), [rootSpanId, '2'.repeat(16)]);

    await f.memory.deleteThread({ threadId: 'root' });
    assert.ok(await f.observability.getTrace({ traceId: forkTrace }), 'leave the queued deletion unprocessed');
    // Simulate an interruption after removing a branch root but before its next span batch.
    const orphanedSpan = '8'.repeat(16);
    await f.span(orphanedSpan, {
        traceId: legacyForkTrace,
        parentSpanId: '6'.repeat(16),
        threadId: null,
        resourceId: null,
    });
    const telemetry = createClient({
        url: pathToFileURL(join(f.directory, 'diagnostics.db.telemetry')).href,
    });

    try {
        await telemetry.batch(
            [
                {
                    sql: 'INSERT INTO htp_trace_deletion_spans (traceId, spanId) VALUES (?, ?)',
                    args: [legacyForkTrace, orphanedSpan],
                },
                {
                    sql: `DELETE FROM "${TABLE_SPANS}" WHERE traceId = ? AND spanId = ?`,
                    args: [legacyForkTrace, '6'.repeat(16)],
                },
            ],
            'write',
        );
    } finally {
        telemetry.close();
    }

    await f.storage.close();

    // Restart between deleting the conversation and flushing telemetry to exercise the durable queue.
    const reopened = new RuntimeStorage({ id: 'reopen', path: join(f.directory, 'diagnostics.db') });
    t.after(() => reopened.close());
    await reopened.init();
    await reopened.flushDeletedTelemetry();
    const observability = await reopened.getStore('observability');
    const reopenedState = await reopened.getStore('threadState');
    assert.equal(await observability.getTrace({ traceId }), null);
    assert.equal(await observability.getTrace({ traceId: forkTrace }), null);
    assert.equal(await observability.getTrace({ traceId: legacyForkTrace }), null);
    const reopenedTelemetry = createClient({
        url: pathToFileURL(join(f.directory, 'diagnostics.db.telemetry')).href,
    });

    try {
        const { rows } = await reopenedTelemetry.execute({
            sql: `SELECT spanId FROM "${TABLE_SPANS}" WHERE traceId = ? AND spanId = ?`,
            args: [legacyForkTrace, orphanedSpan],
        });

        assert.deepEqual(rows, [], 'a descendant on the durable worklist is removed after restart');
    } finally {
        reopenedTelemetry.close();
    }

    assert.ok(await observability.getTrace({ traceId: otherWorkspaceTrace }));
    assert.equal(await reopenedState.getState({ threadId: 'root', type: 'goal' }), undefined);
    assert.ok(await observability.getTrace({ traceId: '9'.repeat(32) }));
    assert.ok(await reopenedState.getState({ threadId: 'unrelated', type: 'goal' }));
});

test('exporting a traced descendant includes its branches and descendants without parent or sibling payloads', async (t) => {
    const f = await fixture(t);
    await new Memory({ storage: f.storage }).createThread({ threadId: 'grandchild', resourceId: 'child-resource' });
    await f.span('4'.repeat(16), { parentSpanId: rootSpanId, input: 'PARENT_SIBLING_SECRET' });
    await f.span('5'.repeat(16), {
        parentSpanId: '3'.repeat(16),
        threadId: 'traced-child',
        resourceId: 'child-resource',
        spanType: SpanType.MODEL_INFERENCE,
        input: [{ role: 'user', content: 'Child historical input' }],
        output: 'Child response',
    });
    await f.span('6'.repeat(16), {
        parentSpanId: '3'.repeat(16),
        threadId: 'grandchild',
        resourceId: 'child-resource',
    });
    await f.span('7'.repeat(16), {
        parentSpanId: rootSpanId,
        threadId: 'traced-child',
        resourceId: 'child-resource',
        endedAt: null,
    });
    await f.span('8'.repeat(16), {
        parentSpanId: rootSpanId,
        threadId: 'traced-child',
        resourceId: 'other-resource',
        input: 'CROSS_RESOURCE_SECRET',
    });
    const bundle = await exportSessionDiagnostics({
        ...f.options,
        threadId: 'traced-child',
        workspace: { ...f.options.workspace, resourceId: 'child-resource' },
    });

    assert.equal(bundle.rootThreadId, 'traced-child');
    assert.deepEqual(bundle.sessions.map((session) => session.threadId).sort(), ['grandchild', 'traced-child']);
    assert.equal(bundle.sessions[0].relationship, 'root');
    assert.equal(bundle.sessions[0].parentThreadId, undefined);
    const grandchild = bundle.sessions.find((session) => session.threadId === 'grandchild');
    assert.equal(grandchild.parentThreadId, 'traced-child');
    const spans = bundle.traces.flatMap((trace) => trace.spans);
    assert.deepEqual(
        spans.map((span) => span.spanId).sort(),
        ['3', '5', '6', '7'].map((id) => id.repeat(16)),
    );
    assert.equal(spans.find((span) => span.spanId === '5'.repeat(16)).input[0].content, 'Child historical input');
    assert.ok(!bundle.completeness.some((issue) => issue.code === 'no-recorded-traces'));
    assert.ok(bundle.completeness.some((issue) => issue.code === 'unfinished-span'));
    assert.doesNotMatch(
        JSON.stringify(bundle),
        /PARENT_SIBLING_SECRET|CROSS_RESOURCE_SECRET|Actual historical system prompt|UNRELATED/,
    );
});

test('descendant branch discovery includes anchors beyond the first identity page', async (t) => {
    const f = await fixture(t);
    const ids = Array.from({ length: 101 }, (_, index) => (index + 100).toString(16).padStart(16, '0'));

    for (const spanId of ids) {
        await f.span(spanId, {
            parentSpanId: rootSpanId,
            threadId: 'traced-child',
            resourceId: 'child-resource',
            input: `Child branch ${spanId}`,
        });
    }

    const bundle = await exportSessionDiagnostics({
        ...f.options,
        threadId: 'traced-child',
        workspace: { ...f.options.workspace, resourceId: 'child-resource' },
    });
    const exportedIds = bundle.traces.flatMap((trace) => trace.spans.map((span) => span.spanId)).sort();
    assert.deepEqual(exportedIds, [...ids, '3'.repeat(16)].sort());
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

test('data URIs preserve media parameters and percent-encoded binary octets, rejecting malformed escapes', async (t) => {
    const f = await fixture(t);
    const cases = [
        ['data:text/plain;charset=utf-8,hello%20world', 'text/plain;charset=utf-8', 'aGVsbG8gd29ybGQ='],
        ['data:application/octet-stream,%00%FF%0F', 'application/octet-stream', 'AP8P'],
        ['data:text/plain;charset=utf-8;base64,aGVsbG8=', 'text/plain;charset=utf-8', 'aGVsbG8='],
        ['data:,a+b', undefined, 'YSti'],
        ['data:,bad%0', undefined, undefined],
        ['data:,bad%GG', undefined, undefined],
    ];

    await f.memory.saveMessages({
        messages: [
            message(
                'uri-cases',
                9,
                'user',
                cases.map(([url]) => ({ type: 'file', url })),
            ),
        ],
    });
    const bundle = await exportSessionDiagnostics(f.options);
    const assets = bundle.assets.filter((asset) => asset.messageId === 'uri-cases');
    assert.equal(assets.length, cases.length);

    for (const [index, [, mediaType, data]] of cases.entries()) {
        assert.equal(assets[index].status, data === undefined ? 'missing' : 'embedded');
        assert.equal(assets[index].data, data);
        assert.equal(assets[index].mediaType, mediaType);
    }
});

test('cross-resource child attachments never use same-named files from the root workspace', async (t) => {
    const f = await fixture(t);
    await f.memory.saveMessages({
        messages: [
            {
                ...message(
                    'child-file',
                    10,
                    'user',
                    [
                        { type: 'file', url: './attached.bin' },
                        { type: 'file', url: 'data:application/octet-stream,%00%FF%0F' },
                    ],
                    'traced-child',
                ),
                resourceId: 'child-resource',
            },
            message('fork-file', 11, 'user', [{ type: 'file', url: './attached.bin' }], 'fork'),
        ],
    });
    const bundle = await exportSessionDiagnostics(f.options);
    const asset = bundle.assets.find((asset) => asset.messageId === 'child-file');
    assert.equal(asset.status, 'missing');
    assert.equal(asset.data, undefined);
    assert.equal(asset.source, './attached.bin');
    const inline = bundle.assets.find((asset) => asset.messageId === 'child-file' && asset.partIndex === 1);
    assert.equal(inline.status, 'embedded');
    assert.equal(inline.data, 'AP8P');
    const fork = bundle.assets.find((asset) => asset.messageId === 'fork-file');
    assert.equal(fork.status, 'embedded');
    assert.equal(fork.data, 'AP8P');
});

test('nested traced descendants retain the nearest parent across unthreaded spans and fork metadata', async (t) => {
    const f = await fixture(t);
    const memoryApi = new Memory({ storage: f.storage });
    await memoryApi.createThread({ threadId: 'grandchild', resourceId: 'child-resource' });
    await memoryApi.createThread({
        threadId: 'nested-fork',
        resourceId: 'child-resource',
        metadata: { parentThreadId: 'traced-child', forkedSubagent: true },
    });
    // Insert descendants before their intermediate parent: storage order is not ancestry.
    await f.span('5'.repeat(16), {
        parentSpanId: '4'.repeat(16),
        threadId: 'grandchild',
        resourceId: 'child-resource',
    });
    await f.span('6'.repeat(16), {
        parentSpanId: rootSpanId,
        threadId: 'nested-fork',
        resourceId: 'child-resource',
    });
    await f.span('4'.repeat(16), {
        parentSpanId: '3'.repeat(16),
        threadId: undefined,
        resourceId: undefined,
    });
    const bundle = await exportSessionDiagnostics(f.options);
    const grandchild = bundle.sessions.find((session) => session.threadId === 'grandchild');
    assert.equal(grandchild.parentThreadId, 'traced-child');
    assert.equal(grandchild.relationship, 'trace-descendant');
    const fork = bundle.sessions.find((session) => session.threadId === 'nested-fork');
    assert.equal(fork.parentThreadId, 'traced-child');
    assert.equal(fork.relationship, 'fork');
});

test(
    'non-regular attachments are unavailable without waiting for a FIFO writer',
    { skip: process.platform === 'win32' },
    async (t) => {
        const directory = await mkdtemp(join(tmpdir(), 'htp-diagnostic-fifo-'));
        t.after(() => rm(directory, { recursive: true, force: true }));
        await promisify(execFile)('mkfifo', [join(directory, 'pipe')]);
        // A child process bounds even a synchronous regression that freezes its event loop.
        // Use real storage/files; only retained-context and trace-flush boundaries are inert.
        const script = `
        import { RuntimeStorage } from './dist/runtime/storage.js';
        import { Memory } from '@mastra/memory';
        import { exportSessionDiagnostics } from './dist/runtime/session-diagnostics.js';
        const storage = new RuntimeStorage({ id: 'fifo', path: process.argv[1] + '/diagnostics.db' });
        await storage.init();
        try {
            await new Memory({ storage }).createThread({ threadId: 'root', resourceId: 'workspace' });
            const memory = await storage.getStore('memory');
            await memory.saveMessages({ messages: [{
                id: 'file', threadId: 'root', resourceId: 'workspace', role: 'user', createdAt: new Date(0),
                content: { format: 2, parts: [{ type: 'file', url: './pipe' }, { type: 'file', url: './' }] },
            }] });
            const bundle = await exportSessionDiagnostics({
                storage, mastra: { observability: { flush: async () => {} } },
                appVersion: 'test', threadId: 'root', tracingEnabled: false,
                workspace: { resourceId: 'workspace', path: process.argv[1] },
                isRunning: async () => false, retainedContext: async () => null,
            });
            process.stdout.write(JSON.stringify(bundle.assets.map(({ status, data }) => ({ status, data }))));
        } finally {
            await storage.close();
        }
    `;
        const { stdout } = await promisify(execFile)(
            process.execPath,
            ['--input-type=module', '-e', script, directory],
            {
                timeout: 15_000,
            },
        );

        assert.deepEqual(JSON.parse(stdout), [{ status: 'missing' }, { status: 'missing' }]);
    },
);

test(
    'replacing the canonical workspace root with a symlink cannot export outside attachment bytes',
    { skip: process.platform !== 'linux' },
    async (t) => {
        const f = await fixture(t);
        const workspace = f.options.workspace.path;
        const outside = join(f.directory, 'outside-workspace');
        await mkdir(outside);
        await writeFile(join(workspace, 'payload.bin'), 'SAFE_ATTACHMENT');
        await writeFile(join(outside, 'payload.bin'), 'DO_NOT_EXPORT_OUTSIDE_BYTES');
        const sources = [
            './payload.bin',
            join(workspace, 'payload.bin'),
            pathToFileURL(join(workspace, 'payload.bin')).href,
        ];

        await f.memory.saveMessages({
            messages: [
                message(
                    'workspace-root-file',
                    12,
                    'user',
                    sources.map((url) => ({ type: 'file', url })),
                ),
            ],
        });
        const before = await exportSessionDiagnostics(f.options);
        const safeAssets = before.assets.filter((asset) => asset.messageId === 'workspace-root-file');
        assert.equal(safeAssets.length, sources.length);

        for (const asset of safeAssets) {
            assert.equal(asset.status, 'embedded');
            assert.equal(Buffer.from(asset.data, 'base64').toString(), 'SAFE_ATTACHMENT');
        }

        await rename(workspace, join(f.directory, 'parked-workspace'));
        await symlink(outside, workspace, 'dir');

        const after = await exportSessionDiagnostics(f.options);
        const rejectedAssets = after.assets.filter((asset) => asset.messageId === 'workspace-root-file');
        assert.equal(rejectedAssets.length, sources.length);
        assert.deepEqual(
            rejectedAssets.map((asset) => asset.source),
            sources,
        );

        for (const asset of rejectedAssets) {
            assert.equal(asset.status, 'missing');
            assert.equal(asset.data, undefined);
        }

        const inline = after.assets.find((asset) => asset.messageId === 'user' && asset.partIndex === 1);
        assert.equal(inline.status, 'embedded');
        assert.equal(inline.data, 'AP8P');
    },
);

for (const destination of ['outside', 'protected']) {
    for (const phase of ['before-directory-open', 'after-directory-open']) {
        test(
            `attachment confinement survives ${destination} ancestor symlink replacement ${phase}`,
            {
                skip: process.platform !== 'linux',
            },
            async (t) => {
                const f = await fixture(t);
                const workspace = f.options.workspace.path;
                const ancestor = join(workspace, 'race');
                const target = join(destination === 'outside' ? f.directory : workspace, 'secret-store');
                await mkdir(ancestor);
                await mkdir(target);
                await writeFile(join(ancestor, 'payload.bin'), 'SAFE_ATTACHMENT');
                await writeFile(join(target, 'payload.bin'), 'DO_NOT_EXPORT_PROTECTED_BYTES');
                await f.memory.saveMessages({
                    messages: [message('racing-file', 12, 'user', [{ type: 'file', url: './race/payload.bin' }])],
                });
                const protection = await f.protect(target);
                const open = fs.open;
                let swapped = false;
                // Interpose only at the OS-open boundary to deterministically schedule a
                // real rename/symlink race. Actual descriptors, checks and reads are unchanged.
                const mocked = t.mock.method(fs, 'open', async (path, ...args) => {
                    const trigger = phase === 'before-directory-open' ? '/race' : '/payload.bin';

                    if (
                        !swapped &&
                        (String(path) === join(ancestor, 'payload.bin') || String(path).endsWith(trigger))
                    ) {
                        // Descendant pinning also opens payload.bin. Schedule the
                        // race only while opening the allowed attachment, not a pin.
                        if (
                            phase === 'after-directory-open' &&
                            (await fs.realpath(dirname(String(path)))) !== ancestor
                        ) {
                            return open(path, ...args);
                        }

                        swapped = true;
                        await rename(ancestor, join(workspace, 'parked'));
                        await symlink(target, ancestor, 'dir');
                    }

                    return open(path, ...args);
                });

                syncBuiltinESMExports();
                t.after(() => {
                    mocked.mock.restore();
                    syncBuiltinESMExports();
                });
                const bundle = await exportSessionDiagnostics({ ...f.options, excludedAttachmentRoots: [protection] });
                assert.equal(swapped, true, 'the race must occur at the intended file-system boundary');
                const asset = bundle.assets.find((asset) => asset.messageId === 'racing-file');

                if (phase === 'before-directory-open') {
                    assert.equal(asset.status, 'missing');
                    assert.equal(asset.data, undefined);
                } else {
                    assert.equal(asset.status, 'embedded');
                    assert.equal(Buffer.from(asset.data, 'base64').toString(), 'SAFE_ATTACHMENT');
                }
            },
        );
    }
}

test(
    'protected directory identities cannot be moved into an allowed attachment ancestor',
    {
        skip: process.platform !== 'linux',
    },
    async (t) => {
        const f = await fixture(t);
        const workspace = f.options.workspace.path;
        const ancestor = join(workspace, 'race');
        const protectedRoot = join(workspace, '.runtime');
        await mkdir(ancestor);
        await mkdir(protectedRoot);
        await writeFile(join(ancestor, 'payload.bin'), 'SAFE_ATTACHMENT');
        await writeFile(join(protectedRoot, 'payload.bin'), 'DO_NOT_EXPORT_PROTECTED_BYTES');
        const identity = await stat(protectedRoot, { bigint: true });
        await f.memory.saveMessages({
            messages: [message('directory-race', 13, 'user', [{ type: 'file', url: './race/payload.bin' }])],
        });
        const protection = await f.protect(protectedRoot);
        const open = fs.open;
        let moved = false;
        // Only schedule real filesystem moves at the open boundary. Recreate the
        // old protected pathname so rechecking paths cannot substitute for pinning.
        const mocked = t.mock.method(fs, 'open', async (path, ...args) => {
            if (!moved && String(path).endsWith('/race')) {
                moved = true;
                await rename(ancestor, join(workspace, 'parked'));
                await rename(protectedRoot, ancestor);
                await mkdir(protectedRoot);
            }

            return open(path, ...args);
        });

        syncBuiltinESMExports();
        t.after(() => {
            mocked.mock.restore();
            syncBuiltinESMExports();
        });
        const bundle = await exportSessionDiagnostics({ ...f.options, excludedAttachmentRoots: [protection] });
        assert.equal(moved, true);
        assert.equal((await stat(ancestor, { bigint: true })).ino, identity.ino);
        assert.equal((await fs.lstat(ancestor)).isSymbolicLink(), false);
        const asset = bundle.assets.find((asset) => asset.messageId === 'directory-race');
        assert.equal(asset.status, 'missing');
        assert.equal(asset.data, undefined);
        assert.equal(asset.source, './race/payload.bin');
        assert.equal(bundle.assets.find((asset) => asset.source?.endsWith('attached.bin')).status, 'embedded');
    },
);

for (const relocated of ['directory', 'file', 'new-file']) {
    test(
        `protected descendant ${relocated} relocation cannot embed credentials while the root remains in place`,
        { skip: process.platform !== 'linux' },
        async (t) => {
            const f = await fixture(t);
            const workspace = f.options.workspace.path;
            const ancestor = join(workspace, 'race');
            const protectedRoot = join(workspace, '.runtime');
            const child = join(protectedRoot, 'credentials');
            await mkdir(ancestor);
            await mkdir(child, { recursive: true });
            await writeFile(join(ancestor, 'payload.bin'), 'SAFE_ATTACHMENT');

            if (relocated !== 'new-file') {
                await writeFile(join(child, 'payload.bin'), 'DO_NOT_EXPORT_DESCENDANT_CREDENTIALS');
            }

            const rootIdentity = await stat(protectedRoot, { bigint: true });
            await f.memory.saveMessages({
                messages: [message('descendant-race', 15, 'user', [{ type: 'file', url: './race/payload.bin' }])],
            });
            const protection = await f.protect(protectedRoot);
            const open = fs.open;
            let moved = false;
            // Interpose only to schedule real renames after path validation and
            // before opening the attachment. Native descriptors and reads stay real.
            const mocked = t.mock.method(fs, 'open', async (path, ...args) => {
                const trigger = relocated === 'directory' ? '/race' : '/payload.bin';

                if (moved || !String(path).endsWith(trigger)) {
                    return open(path, ...args);
                }

                // Protected-file pinning also opens payload.bin; only race after
                // its parent is the allowed attachment directory.
                if (relocated !== 'directory' && (await fs.realpath(dirname(String(path)))) !== ancestor) {
                    return open(path, ...args);
                }

                moved = true;

                if (relocated === 'directory') {
                    await rename(ancestor, join(workspace, 'parked'));
                    await rename(child, ancestor);
                } else {
                    if (relocated === 'new-file') {
                        await writeFile(join(child, 'payload.bin'), 'DO_NOT_EXPORT_DESCENDANT_CREDENTIALS');
                    }

                    await rename(join(child, 'payload.bin'), join(ancestor, 'payload.bin'));
                }

                return open(path, ...args);
            });

            syncBuiltinESMExports();
            t.after(() => {
                mocked.mock.restore();
                syncBuiltinESMExports();
            });
            const bundle = await exportSessionDiagnostics({ ...f.options, excludedAttachmentRoots: [protection] });
            assert.equal(moved, true, 'the relocation must occur at the intended open boundary');
            assert.equal((await stat(protectedRoot, { bigint: true })).ino, rootIdentity.ino);
            assert.equal((await stat(join(ancestor, 'payload.bin'))).nlink, 1);
            const asset = bundle.assets.find((asset) => asset.messageId === 'descendant-race');
            assert.equal(asset.status, 'missing');
            assert.equal(asset.data, undefined);
            assert.equal(asset.source, './race/payload.bin');
            assert.equal(bundle.assets.find((asset) => asset.source?.startsWith('data:')).data, 'AP8P');
            assert.equal(
                JSON.stringify(bundle).includes(Buffer.from('DO_NOT_EXPORT_DESCENDANT_CREDENTIALS').toString('base64')),
                false,
            );
        },
    );
}

test(
    'hard links to protected stores are unavailable without suppressing singly linked files or inline bytes',
    {
        skip: process.platform !== 'linux',
    },
    async (t) => {
        const f = await fixture(t);
        const workspace = f.options.workspace.path;
        const protectedRoot = join(workspace, '.runtime');
        await mkdir(protectedRoot);
        const database = join(protectedRoot, 'htp.db');
        await writeFile(database, 'UNRELATED_SESSIONS_AND_CREDENTIALS');
        const alias = join(workspace, 'alias.db');
        await link(database, alias);
        assert.equal((await stat(alias)).nlink, 2);
        await f.memory.saveMessages({
            messages: [message('hard-link', 14, 'user', [{ type: 'file', url: './alias.db' }])],
        });
        const bundle = await exportSessionDiagnostics({
            ...f.options,
            excludedAttachmentRoots: [await f.protect(protectedRoot)],
        });
        const asset = bundle.assets.find((asset) => asset.messageId === 'hard-link');
        assert.equal(asset.status, 'missing');
        assert.equal(asset.data, undefined);
        assert.equal(asset.source, './alias.db');
        assert.match(asset.reason, /multiply linked/);
        assert.equal(bundle.assets.find((asset) => asset.source?.endsWith('attached.bin')).status, 'embedded');
        assert.equal(bundle.assets.find((asset) => asset.source?.startsWith('data:')).data, 'AP8P');
    },
);

test('unavailable protected roots disable local embedding but preserve inline bytes and history', async (t) => {
    const f = await fixture(t);
    const bundle = await exportSessionDiagnostics({
        ...f.options,
        excludedAttachmentRoots: [await f.protect(join(f.directory, 'absent-runtime'))],
    });

    assert.equal(bundle.sessions[0].messages.length, 3);
    assert.equal(bundle.assets.find((asset) => asset.source?.endsWith('attached.bin')).status, 'missing');
    assert.equal(bundle.assets.find((asset) => asset.source?.startsWith('data:')).data, 'AP8P');
    assert.ok(bundle.completeness.some((issue) => issue.code === 'unavailable-attachment'));
});

test(
    'an incomplete protected subtree fails local embedding closed and releases partial pins',
    { skip: process.platform !== 'linux' },
    async (t) => {
        const f = await fixture(t);
        const root = join(f.options.workspace.path, '.runtime');
        await mkdir(join(root, 'credentials'), { recursive: true });
        await symlink(join(f.directory, 'unavailable'), join(root, 'credentials', 'linked-store'));
        const protection = await f.protect(root);
        const open = fs.open;
        const handles = [];
        // Observe real descriptors only; the unsupported descendant is a real symlink.
        const mocked = t.mock.method(fs, 'open', async (...args) => {
            const handle = await open(...args);
            handles.push(handle);

            return handle;
        });

        syncBuiltinESMExports();
        t.after(() => {
            mocked.mock.restore();
            syncBuiltinESMExports();
        });
        const bundle = await exportSessionDiagnostics({ ...f.options, excludedAttachmentRoots: [protection] });
        assert.equal(bundle.assets.find((asset) => asset.source?.endsWith('attached.bin')).status, 'missing');
        assert.equal(bundle.assets.find((asset) => asset.source?.startsWith('data:')).data, 'AP8P');
        assert.equal(bundle.sessions[0].messages.length, 3);
        assert.ok(bundle.completeness.some((issue) => issue.code === 'unavailable-attachment'));
        assert.ok(handles.length > 0);

        for (const handle of handles) {
            await assert.rejects(handle.stat(), { code: 'EBADF' });
        }
    },
);

test(
    'protected directory pins and traversal descriptors close when capture fails',
    {
        skip: process.platform !== 'linux',
    },
    async (t) => {
        const f = await fixture(t);
        const root = join(f.options.workspace.path, '.runtime');
        await mkdir(join(root, 'credentials'), { recursive: true });
        await writeFile(join(root, 'credentials', 'token'), 'PROTECTED_FIXTURE_TOKEN');
        const protection = await f.protect(root);
        const open = fs.open;
        const handles = [];
        const mocked = t.mock.method(fs, 'open', async (...args) => {
            const handle = await open(...args);
            handles.push(handle);

            return handle;
        });

        syncBuiltinESMExports();
        t.after(() => {
            mocked.mock.restore();
            syncBuiltinESMExports();
        });
        t.mock.method(f.memory, 'listMessages', async () => {
            throw new Error('History unavailable');
        });
        await assert.rejects(
            exportSessionDiagnostics({ ...f.options, excludedAttachmentRoots: [protection] }),
            /History unavailable/,
        );
        assert.ok(handles.length > 0);

        for (const handle of handles) {
            await assert.rejects(handle.stat(), { code: 'EBADF' });
        }
    },
);

test('attachment references cannot copy application stores even when the workspace contains them', async (t) => {
    const f = await fixture(t);
    const bundle = await exportSessionDiagnostics({
        ...f.options,
        workspace: { ...f.options.workspace, path: f.directory },
        excludedAttachmentRoots: [await f.protect(f.directory)],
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

for (const representation of ['data URI', 'inline data']) {
    test(`base64 ${representation} validates grouping and padding while preserving empty and unpadded bytes`, async (t) => {
        const f = await fixture(t);
        const cases = [
            ['', ''],
            ['Zg==', 'Zg=='],
            ['Zg', 'Zg=='],
            ['Zm8=', 'Zm8='],
            ['Zm8', 'Zm8='],
            ['Zm9v', 'Zm9v'],
            ['==', undefined],
            ['=', undefined],
            ['Zg=', undefined],
            ['Zm8==', undefined],
            ['Zm9v=', undefined],
            ['Z', undefined],
            ['Z===', undefined],
            ['Z=g=', undefined],
            ['Zh==', undefined],
            ['Zm9=', undefined],
        ];

        await f.memory.saveMessages({
            messages: [
                message(
                    'base64-padding',
                    20,
                    'user',
                    cases.map(([encoded]) => ({
                        type: 'file',
                        mediaType: 'application/octet-stream',
                        ...(representation === 'data URI'
                            ? { url: `data:application/octet-stream;base64,${encoded}` }
                            : { data: encoded }),
                    })),
                ),
            ],
        });
        const bundle = await exportSessionDiagnostics(f.options);
        const assets = bundle.assets.filter((asset) => asset.messageId === 'base64-padding');
        assert.equal(assets.length, cases.length);

        for (const [index, [encoded, expected]] of cases.entries()) {
            assert.equal(assets[index].status, expected === undefined ? 'missing' : 'embedded', encoded);
            assert.equal(assets[index].data, expected, encoded);
            assert.equal(
                assets[index].source,
                representation === 'data URI' ? `data:application/octet-stream;base64,${encoded}` : encoded,
            );
        }
    });
}

test('missing inference payload notices belong to the recorded descendant or fall back to the scanned thread', async (t) => {
    const f = await fixture(t);
    await f.span('4'.repeat(16), {
        parentSpanId: '3'.repeat(16),
        spanType: SpanType.MODEL_INFERENCE,
        threadId: 'traced-child',
        resourceId: 'child-resource',
    });
    await f.span('5'.repeat(16), {
        parentSpanId: rootSpanId,
        spanType: SpanType.MODEL_INFERENCE,
        threadId: null,
    });
    const bundle = await exportSessionDiagnostics(f.options);

    for (const code of ['missing-model-input', 'missing-model-output', 'unavailable-tool-definitions']) {
        assert.deepEqual(
            bundle.completeness
                .filter((issue) => issue.code === code)
                .map((issue) => issue.threadId)
                .sort(),
            ['root', 'traced-child'],
            code,
        );
    }
});

test(
    'runtime root replacement before protected pinning cannot embed credentials from the moved original',
    { skip: process.platform !== 'linux' },
    async (t) => {
        const f = await fixture(t);
        const workspace = f.options.workspace.path;
        const root = join(workspace, '.runtime');
        const moved = join(workspace, 'moved-runtime');
        await mkdir(root);
        await writeFile(join(root, 'credential'), 'DO_NOT_EXPORT_ORIGINAL_RUNTIME');
        await f.memory.saveMessages({
            messages: [message('root-substitution', 21, 'user', [{ type: 'file', url: './moved-runtime/credential' }])],
        });
        const originalIdentity = await stat(root, { bigint: true });
        const protection = await f.protect(root);
        const open = fs.open;
        let swapped = false;
        // Schedule a real rename/replacement after root realpath but before its descriptor is opened.
        const mocked = t.mock.method(fs, 'open', async (path, ...args) => {
            if (!swapped && String(path).endsWith('/.runtime')) {
                swapped = true;
                await rename(root, moved);
                await mkdir(root);
            }

            return open(path, ...args);
        });

        syncBuiltinESMExports();
        t.after(() => {
            mocked.mock.restore();
            syncBuiltinESMExports();
        });
        const bundle = await exportSessionDiagnostics({ ...f.options, excludedAttachmentRoots: [protection] });
        assert.equal(swapped, true);
        assert.equal((await stat(moved, { bigint: true })).ino, originalIdentity.ino);
        const asset = bundle.assets.find((asset) => asset.messageId === 'root-substitution');
        assert.equal(asset.status, 'missing');
        assert.equal(asset.data, undefined);
        assert.equal(asset.source, './moved-runtime/credential');
        assert.equal(bundle.assets.find((asset) => asset.source?.startsWith('data:')).data, 'AP8P');
    },
);
