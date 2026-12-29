import { stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { workerData } from 'node:worker_threads';
import { createClient } from '@libsql/client';

export interface TelemetryDeletionWorkerData {
    primaryUrl: string;
    telemetryUrl: string;
    queueTable: string;
    spansTable: string;
}

const WORKLIST = 'htp_trace_deletion_spans';
const batchSize = 500;
const { primaryUrl, telemetryUrl, queueTable, spansTable } = workerData as TelemetryDeletionWorkerData;

// A removed or relocated data directory must not be recreated by cleanup.
await Promise.all([stat(new URL(primaryUrl)), stat(new URL(telemetryUrl))]);
const primary = createClient({ url: primaryUrl, timeout: 5000 });
const telemetry = createClient({ url: telemetryUrl, timeout: 5000 });

async function drain(): Promise<void> {
    const next = async () =>
        (await primary.execute(`SELECT threadId, resourceId FROM "${queueTable}" LIMIT 1`)).rows.at(0);
    let thread = await next();
    if (!thread) {
        return;
    }
    // Build the index off the runtime thread, including when upgrading a large existing database.
    await telemetry.execute('PRAGMA synchronous = FULL');
    await telemetry.execute(
        `CREATE INDEX IF NOT EXISTS htp_trace_parent_idx ON "${spansTable}" (traceId, parentSpanId)`,
    );
    await telemetry.execute(`CREATE TABLE IF NOT EXISTS "${WORKLIST}" (
        traceId TEXT NOT NULL,
        spanId TEXT NOT NULL,
        PRIMARY KEY (traceId, spanId)
    ) WITHOUT ROWID`);
    const batch = `SELECT traceId, spanId FROM "${WORKLIST}" ORDER BY traceId, spanId LIMIT ${batchSize}`;
    while (thread) {
        const { threadId, resourceId } = thread;
        if (typeof threadId !== 'string' || typeof resourceId !== 'string') {
            throw new Error('Invalid queued telemetry deletion.');
        }
        // Persist descendants before deleting any parents. A restart can finish a partially removed tree.
        await telemetry.execute({
            sql: `WITH RECURSIVE branch(traceId, spanId) AS (
                SELECT traceId, spanId FROM "${spansTable}" WHERE threadId = ? AND resourceId = ?
                UNION
                SELECT child.traceId, child.spanId FROM branch AS parent
                JOIN "${spansTable}" AS child ON child.traceId = parent.traceId AND child.parentSpanId = parent.spanId
            )
            INSERT OR IGNORE INTO "${WORKLIST}" SELECT traceId, spanId FROM branch`,
            args: [threadId, resourceId],
        });
        for (;;) {
            const [, removed] = await telemetry.batch(
                [
                    `DELETE FROM "${spansTable}" WHERE (traceId, spanId) IN (${batch})`,
                    `DELETE FROM "${WORKLIST}" WHERE (traceId, spanId) IN (${batch})`,
                ],
                'write',
            );
            // Keep the worklist DELETE free of RETURNING: libSQL reports zero rowsAffected for row-producing statements.
            if (removed.rowsAffected < batchSize) {
                break;
            }
            // Give other telemetry writers a chance to acquire the lock between batches.
            await delay(10);
        }
        await primary.execute({
            sql: `DELETE FROM "${queueTable}" WHERE threadId = ? AND resourceId = ?`,
            args: [threadId, resourceId],
        });
        thread = await next();
    }
}

try {
    await drain();
} finally {
    telemetry.close();
    primary.close();
}
