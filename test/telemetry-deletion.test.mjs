import './helpers/offline-sdk.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { createClient } from '@libsql/client';
import { TABLE_SPANS } from '@mastra/core/storage';
import { RuntimeStorage } from '../dist/runtime/storage.js';

const queue = 'htp_trace_deletions';

async function fixture(t) {
    const directory = await mkdtemp(join(tmpdir(), 'htp-deletion-worker-'));
    const path = join(directory, 'primary.db');
    const primaryUrl = pathToFileURL(path).href;
    const telemetryUrl = pathToFileURL(`${path}.telemetry`).href;
    const storage = new RuntimeStorage({ id: 'deletion-test', path });
    const primary = createClient({ url: primaryUrl });
    const telemetry = createClient({ url: telemetryUrl });
    t.after(async () => {
        await storage.close();
        primary.close();
        telemetry.close();
        // libSQL 0.18 releases local database handles when V8 finalizes its statements.
        // Collect before removing the fixture on platforms that prohibit unlinking open files.
        globalThis.gc?.();
        await rm(directory, { recursive: true, force: true });
    });
    await storage.init();
    const enqueue = (id) => primary.execute({ sql: `INSERT INTO "${queue}" VALUES (?, 'workspace')`, args: [id] });
    const queued = async () =>
        (await primary.execute(`SELECT threadId FROM "${queue}" ORDER BY threadId`)).rows.map(
            ({ threadId }) => threadId,
        );
    const seed = (id, count) =>
        telemetry.execute({
            sql: `WITH RECURSIVE spans(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM spans WHERE n < ?)
                  INSERT INTO "${TABLE_SPANS}"
                      (traceId, spanId, parentSpanId, threadId, resourceId, name, spanType, isEvent, startedAt, createdAt, updatedAt)
                  SELECT ?, printf('%016x', n), CASE WHEN n > 1 THEN printf('%016x', 1) END,
                         CASE WHEN n = 1 THEN ? END, CASE WHEN n = 1 THEN 'workspace' END,
                         'Fixture span', 'agent_run', 0, datetime('now'), datetime('now'), datetime('now')
                  FROM spans`,
            args: [count, id, id],
        });
    const spanCount = async (id) => {
        const { rows } = await telemetry.execute({
            sql: `SELECT count(*) AS count FROM "${TABLE_SPANS}" WHERE traceId = ?`,
            args: [id],
        });

        return rows[0].count;
    };

    return { directory, path, primaryUrl, telemetry, storage, enqueue, queued, seed, spanCount };
}

async function waitForFirstBatch(f, id, total) {
    const deadline = performance.now() + 5000;

    while (performance.now() < deadline) {
        const remaining = await f.spanCount(id);

        if (remaining < total) {
            assert.ok(remaining > 0, 'the worker should still have batches to drain');

            return;
        }

        await delay(5);
    }

    assert.fail('the worker did not commit a span batch');
}

test('the telemetry worker drains multiple batches and picks up a flush requested mid-drain', async (t) => {
    const f = await fixture(t);
    const total = 12000;
    await f.seed('first', total);
    await f.seed('second', 1);
    await f.seed('unrelated', 1);
    await f.enqueue('first');
    const first = f.storage.flushDeletedTelemetry();
    await waitForFirstBatch(f, 'first', total);
    await f.enqueue('second');
    await Promise.all([first, f.storage.flushDeletedTelemetry()]);
    assert.equal(await f.spanCount('first'), 0);
    assert.equal(await f.spanCount('second'), 0);
    assert.equal(await f.spanCount('unrelated'), 1);
    assert.deepEqual(await f.queued(), []);
});

test('the telemetry worker leaves the queue and a missing database intact', async (t) => {
    const f = await fixture(t);
    await f.enqueue('pending');
    const missing = join(f.directory, 'missing.db');
    const worker = new Worker(new URL('../dist/runtime/telemetry-deletion-worker.js', import.meta.url), {
        workerData: {
            primaryUrl: f.primaryUrl,
            telemetryUrl: pathToFileURL(missing).href,
            queueTable: queue,
            spansTable: TABLE_SPANS,
        },
    });

    await assert.rejects(once(worker, 'exit'), { code: 'ENOENT' });
    await assert.rejects(stat(missing), { code: 'ENOENT' });
    assert.deepEqual(await f.queued(), ['pending']);
});

test('a telemetry lock timeout keeps the queue available for a later flush', { timeout: 15000 }, async (t) => {
    const f = await fixture(t);
    await f.seed('pending', 1);
    await f.enqueue('pending');
    const lock = await f.telemetry.transaction('write');

    try {
        await assert.rejects(f.storage.flushDeletedTelemetry(), /SQLITE_BUSY/);
    } finally {
        await lock.rollback();
    }

    assert.deepEqual(await f.queued(), ['pending']);
    assert.equal(await f.spanCount('pending'), 1);
    await f.storage.flushDeletedTelemetry();
    assert.equal(await f.spanCount('pending'), 0);
    assert.deepEqual(await f.queued(), []);
});

test('closing interrupts an active drain and reopening completes its durable worklist', async (t) => {
    const f = await fixture(t);
    const total = 30000;
    await f.seed('interrupted', total);
    await f.enqueue('interrupted');
    const draining = f.storage.flushDeletedTelemetry();
    await waitForFirstBatch(f, 'interrupted', total);
    await Promise.all([f.storage.close(), draining]);
    await f.storage.flushDeletedTelemetry();
    assert.deepEqual(await f.queued(), ['interrupted']);
    assert.ok((await f.spanCount('interrupted')) > 0);

    const reopened = new RuntimeStorage({ id: 'reopened-deletion-test', path: f.path });

    try {
        await reopened.init();
        await reopened.flushDeletedTelemetry();
        assert.equal(await f.spanCount('interrupted'), 0);
        assert.deepEqual(await f.queued(), []);
    } finally {
        await reopened.close();
    }
});
