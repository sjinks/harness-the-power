import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { type Client, createClient } from '@libsql/client';
import { TABLE_SPANS, TABLE_THREADS, TABLE_THREAD_STATE } from '@mastra/core/storage';
import { LibSQLStore, ObservabilityLibSQL } from '@mastra/libsql';
import type { TelemetryDeletionWorkerData } from './telemetry-deletion-worker-data.js';

const TRACE_DELETIONS = 'htp_trace_deletions';

export interface DiagnosticBranchPage {
    branches: { traceId: string; spanId: string }[];
    pagination?: { hasMore: boolean };
}

/** Keep high-volume observability reads, writes, and retention on their own database. */
export class RuntimeStorage extends LibSQLStore {
    readonly #primaryClient: Client;
    readonly #diagnosticClient: Client;
    readonly #telemetryUrl: string;
    readonly #primaryUrl: string;
    readonly #legacyReadUrl: string;
    #initialization: Promise<void> | undefined;
    #cleanup: Promise<void> | undefined;
    #cleanupWorker: Worker | undefined;
    #cleanupRequested = false;
    #closing: Promise<void> | undefined;

    public constructor(options: { id: string; path: string; telemetryPath?: string }) {
        const path = pathToFileURL(options.path);
        const telemetry = pathToFileURL(options.telemetryPath ?? `${options.path}.telemetry`);

        if (path.href === telemetry.href) {
            throw new Error('The application and telemetry databases must have different paths.');
        }

        // Keep the adapter's local-file pragmas and transaction gates intact.
        super({ id: options.id, url: path.href });
        this.#primaryUrl = path.href;
        this.#primaryClient = createClient({ url: this.#primaryUrl, timeout: 5000 });
        this.#telemetryUrl = telemetry.href;
        this.#diagnosticClient = createClient({ url: this.#telemetryUrl, timeout: 5000 });
        this.stores.observability = new ObservabilityLibSQL({ client: this.#diagnosticClient });
        path.searchParams.set('mode', 'ro');
        this.#legacyReadUrl = path.href;
    }

    public override init(): Promise<void> {
        this.#initialization ??= this.#initialize().catch((error: unknown) => {
            this.#initialization = undefined;

            throw error;
        });

        return this.#initialization;
    }

    async #initialize(): Promise<void> {
        await this.#diagnosticClient.execute('PRAGMA journal_mode = WAL');
        // Sync the destination before removing the legacy table from another file.
        await this.#diagnosticClient.execute('PRAGMA synchronous = FULL');
        await super.init();
        // The SDK's thread index covers root spans only. Diagnostic exports also
        // page through descendant spans, so cover the filters and sort together.
        await this.#diagnosticClient.execute(`
            CREATE INDEX IF NOT EXISTS htp_diagnostic_span_lookup_idx
            ON "${TABLE_SPANS}" (threadId, resourceId, startedAt, traceId, spanId)
        `);
        await this.#diagnosticClient.execute(`
            CREATE INDEX IF NOT EXISTS "idx_retention_${TABLE_SPANS}_startedAt"
            ON "${TABLE_SPANS}" (startedAt)
        `);
        const hasLegacySpans = await this.#copyLegacySpans();
        await this.#diagnosticClient.execute('PRAGMA synchronous = NORMAL');

        // Keep the cleanup request in the conversation deletion transaction.
        // Thread metadata can be legacy JSON text or SQLite JSONB (flag 8).
        // Match diagnostic exports: a same-resource parentThreadId establishes ownership.
        await this.#primaryClient.batch(
            [
                `CREATE TABLE IF NOT EXISTS "${TRACE_DELETIONS}" (
                    threadId TEXT NOT NULL,
                    resourceId TEXT NOT NULL,
                    PRIMARY KEY (threadId, resourceId)
                )`,
                'DROP TRIGGER IF EXISTS htp_delete_conversation_diagnostics',
                'DROP TRIGGER IF EXISTS htp_queue_conversation_diagnostics_deletion',
                `CREATE TRIGGER htp_queue_conversation_diagnostics_deletion
                 AFTER DELETE ON "${TABLE_THREADS}"
                 BEGIN
                     INSERT OR IGNORE INTO "${TRACE_DELETIONS}" (threadId, resourceId)
                     SELECT id, OLD.resourceId FROM (
                         WITH RECURSIVE owned_threads(id) AS (
                             SELECT OLD.id
                             UNION
                             SELECT child.id FROM "${TABLE_THREADS}" AS child
                             JOIN owned_threads AS parent
                               ON json_extract(CASE WHEN json_valid(child.metadata, 9) THEN child.metadata END, '$.parentThreadId') = parent.id
                             WHERE child.resourceId = OLD.resourceId
                         )
                         SELECT id FROM owned_threads
                     );
                     DELETE FROM "${TABLE_THREAD_STATE}" WHERE threadId = OLD.id;
                 END`,
                ...(hasLegacySpans ? [`DROP TABLE IF EXISTS "${TABLE_SPANS}"`] : []),
            ],
            'write',
        );
    }

    async #copyLegacySpans(): Promise<boolean> {
        const legacy = await this.#primaryClient.execute(`PRAGMA table_info("${TABLE_SPANS}")`);

        if (!legacy.rows.length) {
            return false;
        }

        const target = await this.#diagnosticClient.execute(`PRAGMA table_info("${TABLE_SPANS}")`);
        const targetColumns = new Set(target.rows.map((row) => row.name));
        const columns = legacy.rows
            .map(({ name }) => {
                if (typeof name !== 'string' || !targetColumns.has(name)) {
                    throw new Error('The legacy trace schema has a column the telemetry database cannot preserve.');
                }

                return `"${name.replaceAll('"', '""')}"`;
            })
            .join(', ');

        await this.#diagnosticClient.execute({
            sql: 'ATTACH DATABASE ? AS legacy_telemetry',
            args: [this.#legacyReadUrl],
        });

        try {
            await this.#diagnosticClient.execute(`
                INSERT INTO main."${TABLE_SPANS}" (${columns})
                SELECT ${columns} FROM legacy_telemetry."${TABLE_SPANS}" WHERE true
                ON CONFLICT DO NOTHING
            `);
            const missing = await this.#diagnosticClient.execute(`
                SELECT 1 FROM legacy_telemetry."${TABLE_SPANS}" AS source
                WHERE NOT EXISTS (
                    SELECT 1 FROM main."${TABLE_SPANS}" AS destination
                    WHERE destination.traceId = source.traceId AND destination.spanId = source.spanId
                ) LIMIT 1
            `);

            if (missing.rows.length) {
                throw new Error('Some legacy traces are missing from the telemetry database.');
            }

            return true;
        } finally {
            await this.#diagnosticClient.execute('DETACH DATABASE legacy_telemetry');
        }
    }

    public flushDeletedTelemetry(): Promise<void> {
        if (this.#closing) {
            return this.#closing;
        }

        this.#cleanupRequested = true;
        this.#cleanup ??= this.#deleteQueuedTelemetry().finally(() => {
            this.#cleanup = undefined;
        });

        return this.#cleanup;
    }

    async #deleteQueuedTelemetry(): Promise<void> {
        while (this.#cleanupRequested) {
            this.#cleanupRequested = false;
            const pending = await this.#primaryClient.execute(`SELECT 1 FROM "${TRACE_DELETIONS}" LIMIT 1`);

            if (this.#closing || pending.rows.length === 0) {
                continue;
            }

            await new Promise<void>((resolve, reject) => {
                const workerData = {
                    primaryUrl: this.#primaryUrl,
                    telemetryUrl: this.#telemetryUrl,
                    queueTable: TRACE_DELETIONS,
                    spansTable: TABLE_SPANS,
                } satisfies TelemetryDeletionWorkerData;
                const worker = new Worker(new URL('./telemetry-deletion-worker.js', import.meta.url), { workerData });
                this.#cleanupWorker = worker;
                let failure: Error | undefined;
                worker.once('error', (error) => {
                    failure =
                        error instanceof Error
                            ? error
                            : new Error('Telemetry deletion worker failed.', { cause: error });
                });
                worker.once('exit', (code) => {
                    this.#cleanupWorker = undefined;

                    if (failure !== undefined) {
                        reject(failure);
                    } else if (code === 0 || this.#closing) {
                        resolve();
                    } else {
                        reject(new Error(`Telemetry deletion worker exited with code ${code}.`));
                    }
                });
            });
        }
    }

    public override async close(): Promise<void> {
        this.#closing ??= this.#close();

        return this.#closing;
    }

    async #close(): Promise<void> {
        this.#cleanupRequested = false;
        // The queue and worklist let the next runtime continue an interrupted drain.
        await this.#cleanupWorker?.terminate();
        await this.#cleanup?.catch(() => undefined);

        try {
            await super.close();
        } finally {
            this.#diagnosticClient.close();
            this.#primaryClient.close();
        }
    }

    public async listDiagnosticBranches(
        threadId: string,
        resourceId: string,
        page: number,
    ): Promise<DiagnosticBranchPage> {
        const perPage = 100;
        // listTraces only indexes roots, and this adapter does not implement
        // listBranches/querySpans. Read identities only, scoped to this thread;
        // getBranch remains responsible for retrieving each anchor's subtree.
        const result = await this.#diagnosticClient.execute({
            sql: `SELECT traceId, spanId FROM "${TABLE_SPANS}"
                  WHERE threadId = ? AND resourceId = ?
                  ORDER BY startedAt ASC, traceId ASC, spanId ASC
                  LIMIT ? OFFSET ?`,
            args: [threadId, resourceId, perPage + 1, page * perPage],
        });

        return {
            branches: result.rows.slice(0, perPage).map((row) => {
                if (typeof row.traceId !== 'string' || typeof row.spanId !== 'string') {
                    throw new Error('Invalid recorded span identity');
                }

                return { traceId: row.traceId, spanId: row.spanId };
            }),
            pagination: { hasMore: result.rows.length > perPage },
        };
    }
}
