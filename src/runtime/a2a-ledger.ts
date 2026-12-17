import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Client, createClient } from '@libsql/client';
import { z } from 'zod';

export const A2A_LIMITS = {
    bodyBytes: 65_536,
    textCharacters: 32_768,
    outputCharacters: 262_144,
    messageIdCharacters: 128,
    textParts: 32,
    publications: 64,
    callers: 256,
    tasks: 4096,
    activeTasks: 16,
    pendingRequests: 64,
} as const;

export const agentIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u);
export const labelSchema = z.string().trim().min(1).max(120);
export const publicationSchema = z.object({
    id: agentIdSchema,
    workspacePath: z.string().min(1).max(4096),
    name: labelSchema,
    internalAgentId: z.string().min(1).max(256).optional(),
    active: z.boolean(),
});
const callerSchema = z.object({
    id: z.uuid(),
    name: labelSchema,
    agentIds: z.array(agentIdSchema).max(A2A_LIMITS.publications),
    digest: z.string().regex(/^[a-f0-9]{64}$/u),
    createdAt: z.iso.datetime(),
    revoked: z.boolean(),
});
export const metadataSchema = z.object({
    enabled: z.boolean(),
    requireAuthentication: z.boolean(),
    publications: z.array(publicationSchema).max(A2A_LIMITS.publications),
    callers: z.array(callerSchema).max(A2A_LIMITS.callers),
});
export type A2aMetadata = z.infer<typeof metadataSchema>;
export type A2aPublication = z.infer<typeof publicationSchema>;
export const taskSchema = z.object({
    id: z.uuid(),
    callerId: z.string(),
    agentId: agentIdSchema,
    messageId: z.string().min(1).max(A2A_LIMITS.messageIdCharacters),
    contentDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    workspacePath: z.string().min(1),
    resourceId: z.string().min(1),
    sessionId: z.string().min(1).nullable(),
    state: z.enum(['submitted', 'working', 'input-required', 'completed', 'failed', 'canceled']),
    statusMessage: z.string(),
    output: z.string().max(A2A_LIMITS.outputCharacters),
    timestamp: z.iso.datetime(),
});
export type A2aTask = z.infer<typeof taskSchema>;
export type A2aTaskState = A2aTask['state'];

export function terminal(state: A2aTaskState): boolean {
    return state === 'completed' || state === 'failed' || state === 'canceled';
}

/** Application-private database. No client input contributes to its filename. */
export class A2aLedger {
    readonly #client: Client;

    private constructor(client: Client) {
        this.#client = client;
    }

    public static async create(dataDir: string): Promise<A2aLedger> {
        // dataDir is the trusted runtime profile, not an A2A request parameter.
        await mkdir(dataDir, { recursive: true, mode: 0o700 });
        const client = createClient({ url: pathToFileURL(join(dataDir, 'a2a.db')).href, concurrency: 1 });
        try {
            await client.execute('PRAGMA busy_timeout = 1000');
            await client.execute('PRAGMA journal_mode = WAL');
            await client.execute('PRAGMA synchronous = FULL');
            await client.batch(
                [
                    'CREATE TABLE IF NOT EXISTS a2a_metadata (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL)',
                    `CREATE TABLE IF NOT EXISTS a2a_tasks (
                    id TEXT PRIMARY KEY,
                    caller_id TEXT NOT NULL,
                    agent_id TEXT NOT NULL,
                    message_id TEXT NOT NULL,
                    state TEXT NOT NULL,
                    value TEXT NOT NULL,
                    UNIQUE (caller_id, agent_id, message_id)
                )`,
                ],
                'write',
            );
            return new A2aLedger(client);
        } catch (error) {
            client.close();
            throw error;
        }
    }

    public async metadata(): Promise<A2aMetadata> {
        const result = await this.#client.execute('SELECT value FROM a2a_metadata WHERE id = 1');
        if (!result.rows.length) {
            const defaults = { enabled: false, requireAuthentication: true, publications: [], callers: [] };
            await this.saveMetadata(defaults);
            return defaults;
        }
        return metadataSchema.parse(JSON.parse(z.string().parse(result.rows[0].value)));
    }

    public async saveMetadata(metadata: A2aMetadata): Promise<void> {
        const value = JSON.stringify(metadataSchema.parse(metadata));
        await this.#client.execute({
            sql: 'INSERT INTO a2a_metadata (id, value) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value',
            args: [value],
        });
    }

    public async recover(): Promise<void> {
        const rows = await this.#client.execute(
            "SELECT value FROM a2a_tasks WHERE state NOT IN ('completed', 'failed', 'canceled')",
        );
        const tasks = rows.rows.map((row) => taskSchema.parse(JSON.parse(z.string().parse(row.value))));
        if (tasks.length) {
            await this.#client.batch(
                tasks.map((task) => {
                    task.state = 'failed';
                    task.statusMessage =
                        'Execution was interrupted by runtime shutdown or restart. It was not replayed; inspect local work before submitting a new message.';
                    task.timestamp = new Date().toISOString();
                    return {
                        sql: 'UPDATE a2a_tasks SET state = ?, value = ? WHERE id = ?',
                        args: [task.state, JSON.stringify(task), task.id],
                    };
                }),
                'write',
            );
        }
    }

    public async get(id: string): Promise<A2aTask | undefined> {
        const result = await this.#client.execute({ sql: 'SELECT value FROM a2a_tasks WHERE id = ?', args: [id] });
        return result.rows.length ? taskSchema.parse(JSON.parse(z.string().parse(result.rows[0].value))) : undefined;
    }

    public async original(callerId: string, agentId: string, messageId: string): Promise<A2aTask | undefined> {
        const result = await this.#client.execute({
            sql: 'SELECT value FROM a2a_tasks WHERE caller_id = ? AND agent_id = ? AND message_id = ?',
            args: [callerId, agentId, messageId],
        });
        return result.rows.length ? taskSchema.parse(JSON.parse(z.string().parse(result.rows[0].value))) : undefined;
    }

    public async capacity(): Promise<boolean> {
        const result = await this.#client.execute(`SELECT COUNT(*) AS total,
            SUM(CASE WHEN state NOT IN ('completed', 'failed', 'canceled') THEN 1 ELSE 0 END) AS active FROM a2a_tasks`);
        return (
            Number(result.rows[0].total) < A2A_LIMITS.tasks && Number(result.rows[0].active) < A2A_LIMITS.activeTasks
        );
    }

    public async reserve(task: A2aTask): Promise<void> {
        await this.#client.execute({
            sql: 'INSERT INTO a2a_tasks (id, caller_id, agent_id, message_id, state, value) VALUES (?, ?, ?, ?, ?, ?)',
            args: [
                task.id,
                task.callerId,
                task.agentId,
                task.messageId,
                task.state,
                JSON.stringify(taskSchema.parse(task)),
            ],
        });
    }

    public async save(task: A2aTask): Promise<void> {
        // Conditional update also protects terminal states against queued or late SDK events.
        await this.#client.execute({
            sql: "UPDATE a2a_tasks SET state = ?, value = ? WHERE id = ? AND state NOT IN ('completed', 'failed', 'canceled')",
            args: [task.state, JSON.stringify(taskSchema.parse(task)), task.id],
        });
    }

    public close(): void {
        this.#client.close();
    }
}
