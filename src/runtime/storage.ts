import { pathToFileURL } from 'node:url';
import { type Client, createClient } from '@libsql/client';
import { TABLE_SPANS } from '@mastra/core/storage';
import { LibSQLStore } from '@mastra/libsql';

export interface DiagnosticBranchPage {
    branches: { traceId: string; spanId: string }[];
    pagination?: { hasMore: boolean };
}

/** Application-owned reads not provided by the installed LibSQL observability adapter. */
export class RuntimeStorage extends LibSQLStore {
    readonly #diagnosticClient: Client;

    public constructor(options: { id: string; path: string }) {
        const url = pathToFileURL(options.path).href;
        // Keep the adapter's local-file pragmas and transaction gates intact.
        super({ id: options.id, url });
        this.#diagnosticClient = createClient({ url });
    }

    public override async close(): Promise<void> {
        try {
            await super.close();
        } finally {
            this.#diagnosticClient.close();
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
