import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createClient } from '@libsql/client';
import { SpanType } from '@mastra/core/observability';
import { TABLE_SPANS } from '@mastra/core/storage';
import { LibSQLStore } from '@mastra/libsql';
import { SettingsStore } from '../dist/runtime/settings.js';
import { delay, observe, startRuntime } from './helpers/runtime.mjs';

test('diagnostic endpoint exports a real tool conversation with native recorded inputs and enforces workspace ownership', async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'htp-diagnostic-api-'));
    let runtime;
    let observed;
    t.after(async () => {
        observed?.close();
        await runtime?.stop();
        await rm(home, { recursive: true, force: true });
    });
    const workspace = join(home, 'workspace');
    await mkdir(join(workspace, 'src/feature'), { recursive: true });
    await writeFile(join(workspace, 'src/feature/feature.ts'), 'export const value = 1;');
    runtime = await startRuntime({ env: { HOME: home, COPILOT_HOME: join(home, '.copilot') } });
    await runtime.call('PUT', '/htp/settings', { conversationTracing: true });
    const info = await runtime.call('POST', '/htp/workspaces/open', { path: workspace });
    const session = await runtime.call('POST', '/htp/sessions', { workspacePath: workspace, modelId: 'mock/scripted' });
    observed = observe(runtime.client, info.controllerId, session.id);
    await runtime.call('POST', `/htp/sessions/${session.id}/messages`, {
        workspacePath: workspace,
        content: 'Inspect the source [mock:inspect]',
    });
    await observed.waitFor((event) => event.type === 'agent_end', { label: 'diagnostic fixture completion' });
    const response = await runtime.call(
        'GET',
        `/htp/sessions/${session.id}/diagnostics?workspace=${encodeURIComponent(workspace)}`,
        undefined,
        { raw: true },
    );

    assert.equal(response.status, 200);
    const bundle = response.body;
    assert.equal(bundle.format, 'htp-session-diagnostics');
    assert.equal(bundle.rootThreadId, session.id);
    assert.equal(bundle.workspace.path, workspace);
    assert.equal(bundle.tracingEnabledAtExport, true);
    const history = bundle.sessions.find((saved) => saved.threadId === session.id).messages;
    assert.ok(history.some((message) => message.content.parts.some((part) => part.type === 'tool-invocation')));
    const inferences = bundle.traces
        .flatMap((trace) => trace.spans)
        .filter((span) => span.spanType === SpanType.MODEL_INFERENCE);

    assert.ok(
        inferences.some((span) => Array.isArray(span.input)),
        'actual recorded model inputs must be exported',
    );
    const wrongWorkspace = await runtime.call('GET', `/htp/sessions/${session.id}/diagnostics`, undefined, {
        raw: true,
    });

    assert.equal(wrongWorkspace.status, 404);
    await runtime.call('POST', `/htp/sessions/${session.id}/messages`, {
        workspacePath: workspace,
        content: 'Ask for a choice [mock:ask]',
    });
    await observed.waitFor((event) => event.type === 'tool_suspended', { label: 'incomplete question turn' });
    const partial = await runtime.call(
        'GET',
        `/htp/sessions/${session.id}/diagnostics?workspace=${encodeURIComponent(workspace)}`,
    );

    assert.ok(partial.runningAtStart || partial.runningAtEnd);
    assert.ok(partial.completeness.some((issue) => issue.code === 'running-turn'));
    const deleted = await runtime.call(
        'DELETE',
        `/htp/sessions/${session.id}?workspace=${encodeURIComponent(workspace)}`,
    );

    assert.deepEqual(deleted, { ok: true });
    const sql = createClient({ url: pathToFileURL(join(runtime.dataDir, 'htp-telemetry.db')).href });
    const primary = createClient({ url: pathToFileURL(join(runtime.dataDir, 'htp.db')).href });

    try {
        let pending;
        const deadline = Date.now() + 5000;

        do {
            ({ rows: pending } = await primary.execute({
                sql: 'SELECT threadId FROM htp_trace_deletions WHERE threadId = ?',
                args: [session.id],
            }));

            if (!pending.length) {
                break;
            }

            await delay(25);
        } while (Date.now() < deadline);

        assert.deepEqual(pending, [], 'background cleanup acknowledges the deletion');

        for (const { traceId } of partial.traces) {
            const { rows } = await sql.execute({
                sql: `SELECT spanId FROM "${TABLE_SPANS}" WHERE traceId = ?`,
                args: [traceId],
            });

            assert.deepEqual(rows, [], `Deleted session still has trace ${traceId}`);
        }
    } finally {
        primary.close();
        sql.close();
    }
});

test('trace retention defaults to seven days and persists valid changes', async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'htp-retention-settings-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const path = join(home, 'settings.json');
    const settings = new SettingsStore(path);
    assert.equal(settings.get().traceRetentionDays, 7);
    assert.throws(() => settings.update({ traceRetentionDays: 0 }), { status: 400 });
    assert.throws(() => settings.update({ traceRetentionDays: 1.5 }), { status: 400 });
    settings.update({ traceRetentionDays: 2 });
    assert.equal(new SettingsStore(path).get().traceRetentionDays, 2);
});

test('trace retention accepts the maximum and preserves it when an update exceeds it', async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'htp-retention-maximum-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const path = join(home, 'settings.json');
    const settings = new SettingsStore(path);
    settings.update({ traceRetentionDays: 3650 });
    assert.equal(new SettingsStore(path).get().traceRetentionDays, 3650);
    assert.throws(() => settings.update({ traceRetentionDays: 3651 }), { status: 400 });
    assert.equal(settings.get().traceRetentionDays, 3650);
    assert.equal(new SettingsStore(path).get().traceRetentionDays, 3650);
});

test('trace retention falls back to seven days when stored settings cannot be parsed', async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'htp-retention-malformed-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const path = join(home, 'settings.json');
    await writeFile(path, '{"traceRetentionDays":3650');
    assert.equal(new SettingsStore(path).get().traceRetentionDays, 7);
});

test('an out-of-range stored retention setting falls back without discarding other settings', async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'htp-retention-out-of-range-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const path = join(home, 'settings.json');
    await writeFile(path, JSON.stringify({ traceRetentionDays: 3651, conversationTracing: true }));
    const settings = new SettingsStore(path).get();
    assert.equal(settings.traceRetentionDays, 7);
    assert.equal(settings.conversationTracing, true);
});

test('runtime startup moves legacy traces to a separate database and applies retention without moving conversations', async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'htp-retention-runtime-'));
    const path = join(home, 'htp.db');
    const storage = new LibSQLStore({ id: 'retention-fixture', url: pathToFileURL(path).href });
    let runtime;
    t.after(async () => {
        await storage.close();
        await runtime?.stop();
        await rm(home, { recursive: true, force: true });
    });
    new SettingsStore(join(home, 'settings.json')).update({ traceRetentionDays: 2 });
    await storage.init();
    const memory = await storage.getStore('memory');
    await memory.saveThread({
        thread: {
            id: 'conversation',
            resourceId: 'workspace',
            title: 'Retained chat',
            createdAt: new Date(0),
            updatedAt: new Date(0),
        },
    });
    const observability = await storage.getStore('observability');
    const now = Date.now();

    for (const ageInDays of [1, 3]) {
        const startedAt = new Date(now - ageInDays * 86_400_000);
        await observability.createSpan({
            span: {
                traceId: String(ageInDays).repeat(32),
                spanId: String(ageInDays).repeat(16),
                name: 'Recorded turn',
                spanType: SpanType.AGENT_RUN,
                isEvent: false,
                startedAt,
                endedAt: startedAt,
                threadId: 'conversation',
                resourceId: 'workspace',
            },
        });
    }

    await storage.close();
    runtime = await startRuntime({ env: { HOME: home, COPILOT_HOME: home, HTP_DATA_DIR: home } });
    const sql = createClient({ url: pathToFileURL(join(home, 'htp-telemetry.db')).href });
    const primary = createClient({ url: pathToFileURL(path).href });

    try {
        const deadline = Date.now() + 10_000;
        let rows;

        do {
            ({ rows } = await sql.execute(`SELECT traceId FROM "${TABLE_SPANS}" ORDER BY traceId`));
            if (rows.length < 2) break;
            await delay(25);
        } while (Date.now() < deadline);

        assert.deepEqual(
            rows.map(({ traceId }) => traceId),
            ['1'.repeat(32)],
        );
        assert.equal(
            (await primary.execute("SELECT title FROM mastra_threads WHERE id = 'conversation'")).rows[0]?.title,
            'Retained chat',
        );
        assert.deepEqual(
            (await primary.execute(`SELECT name FROM sqlite_schema WHERE name = '${TABLE_SPANS}'`)).rows,
            [],
        );
        assert.deepEqual((await sql.execute("SELECT name FROM sqlite_schema WHERE name = 'mastra_threads'")).rows, []);
    } finally {
        primary.close();
        sql.close();
    }
});
