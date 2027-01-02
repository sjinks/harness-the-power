import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Client, createClient } from '@libsql/client';
import {
    WORKFLOW_PAGE_SIZE,
    type WorkflowRun,
    type WorkflowRunPage,
    workflowRunSchema,
} from '../../shared/workflows.js';

export class WorkflowRunStore {
    private constructor(private readonly db: Client) {}

    public static async open(dataDir: string): Promise<WorkflowRunStore> {
        const db = createClient({ url: pathToFileURL(join(dataDir, 'workflows.db')).href, concurrency: 1 });

        try {
            await db.execute('PRAGMA busy_timeout = 1000');
            await db.execute('PRAGMA journal_mode = WAL');
            await db.execute('PRAGMA synchronous = FULL');
            await db.batch(
                [
                    `CREATE TABLE IF NOT EXISTS htp_workflow_runs (
                    id TEXT PRIMARY KEY,
                    workspace TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    state TEXT NOT NULL,
                    record TEXT NOT NULL
                )`,
                    'CREATE INDEX IF NOT EXISTS htp_workflow_runs_workspace ON htp_workflow_runs (workspace, created_at DESC, id DESC)',
                ],
                'write',
            );

            return new WorkflowRunStore(db);
        } catch (error) {
            db.close();

            throw error;
        }
    }

    static #decode(row: Record<string, unknown>): WorkflowRun {
        if (typeof row.record !== 'string') {
            throw new TypeError('Invalid stored workflow run.');
        }

        const record = workflowRunSchema.parse(JSON.parse(row.record));

        if (record.id !== row.id || record.workspacePath !== row.workspace || record.state !== row.state) {
            throw new Error('Workflow run identity or state does not match storage.');
        }

        return record;
    }

    public async get(id: string): Promise<WorkflowRun | undefined> {
        const { rows } = await this.db.execute({ sql: 'SELECT * FROM htp_workflow_runs WHERE id = ?', args: [id] });

        return rows[0] && WorkflowRunStore.#decode(rows[0]);
    }

    public async insert(run: WorkflowRun): Promise<boolean> {
        const value = workflowRunSchema.parse(run);
        const result = await this.db.execute({
            sql: 'INSERT OR IGNORE INTO htp_workflow_runs (id, workspace, created_at, state, record) VALUES (?, ?, ?, ?, ?)',
            args: [value.id, value.workspacePath, value.createdAt, value.state, JSON.stringify(value)],
        });

        return result.rowsAffected === 1;
    }

    public async update(run: WorkflowRun, previous: WorkflowRun['state']): Promise<void> {
        const value = workflowRunSchema.parse(run);
        const result = await this.db.execute({
            sql: 'UPDATE htp_workflow_runs SET state = ?, record = ? WHERE id = ? AND workspace = ? AND state = ?',
            args: [value.state, JSON.stringify(value), value.id, value.workspacePath, previous],
        });

        if (result.rowsAffected !== 1) {
            throw new Error('Workflow run state changed before persistence.');
        }
    }

    public async list(workspace: string, offset: number): Promise<WorkflowRunPage> {
        const { rows } = await this.db.execute({
            sql: 'SELECT * FROM htp_workflow_runs WHERE workspace = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?',
            args: [workspace, WORKFLOW_PAGE_SIZE + 1, offset],
        });

        return {
            runs: rows.slice(0, WORKFLOW_PAGE_SIZE).map(WorkflowRunStore.#decode),
            hasMore: rows.length > WORKFLOW_PAGE_SIZE,
        };
    }

    public async unfinished(): Promise<WorkflowRun[]> {
        const { rows } = await this.db.execute("SELECT * FROM htp_workflow_runs WHERE state IN ('pending', 'running')");

        return rows.map(WorkflowRunStore.#decode);
    }

    public close(): void {
        this.db.close();
    }
}
