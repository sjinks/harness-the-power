import { DatabaseSync } from 'node:sqlite';
import type { AgentControllerRequestContext } from '@mastra/core/agent-controller';
import { type MastraCompositeStore, type MemoryStorage, TABLE_RESOURCES } from '@mastra/core/storage';
import { type ToolExecuteContext, createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { MEMORY_KEY_PATTERN, MEMORY_NOTE_LIMIT, MEMORY_VALUE_LIMIT, type MemoryOwner } from '../shared/agent-memory.js';
import { RouteError } from './util.js';
import { scopeOf } from './hook-events.js';
import { FORKED_SUBAGENT } from './subagent-depth.js';
import { TOOL } from './tools.js';

const noteKey = z.string().regex(new RegExp(MEMORY_KEY_PATTERN, 'u'));
const noteValue = z.string().trim().min(1).max(MEMORY_VALUE_LIMIT);
const notesSchema = z.record(noteKey, noteValue);
export const memoryUpdateSchema = z.object({ key: noteKey, value: noteValue.nullable() });
const ownerSchema = z.union([
    z.tuple([z.literal('local')]),
    z.tuple([z.literal('telegram'), z.string().regex(/^\d+$/u), z.string().regex(/^\d+$/u)]),
]);
const MEMORY_PREFIX = 'htp:agent-memory:';
const LOCAL_OWNER = JSON.stringify(['local']);

function ownerLabel(owner: z.infer<typeof ownerSchema>): string {
    return owner[0] === 'local' ? 'Desktop' : `Telegram user ${owner[2]} (bot ${owner[1]})`;
}

function resourceFor(resourceId: string, ownerId: string): string {
    let owner: z.infer<typeof ownerSchema>;

    try {
        owner = ownerSchema.parse(JSON.parse(ownerId));
    } catch {
        throw new RouteError('Invalid memory owner', 400);
    }

    return `${MEMORY_PREFIX}${JSON.stringify([resourceId, ...owner])}`;
}

interface MemoryScope {
    resourceId: string;
    threadId: string;
}

async function memoryScope(context?: ToolExecuteContext<unknown>): Promise<MemoryScope> {
    const request = context?.requestContext;
    const link: AgentControllerRequestContext | undefined = request?.get('controller');

    if (
        !link?.threadId ||
        !link.resourceId ||
        !link.getThreadSetting ||
        scopeOf(request).agent?.type ||
        request?.get(FORKED_SUBAGENT)
    ) {
        throw new Error('Persistent memory is available in the main conversation only.');
    }

    if ((await link.getThreadSetting('channel')) === 'mergery') {
        throw new Error('Desktop persistent memory is unavailable in Mergery conversations.');
    }

    const conversation = await link.getThreadSetting('telegramConversation');
    // Existing Telegram threads use bot:user:mode. Keep memory across modes, and keep
    // the conversation resource unchanged so old threads still resume normally.
    const telegram = typeof conversation === 'string' && /^(\d+):(\d+):.+$/u.exec(conversation);

    if (conversation !== undefined && !telegram) {
        throw new Error('Could not determine the Telegram memory owner.');
    }

    const owner = telegram ? ['telegram', telegram[1], telegram[2]] : ['local'];

    return {
        resourceId: `htp:agent-memory:${JSON.stringify([link.resourceId, ...owner])}`,
        threadId: link.threadId,
    };
}

/** Reuses Mastra's working-memory storage with a scope independent of the transcript. */
export class AgentMemory {
    #writes: Promise<void> = Promise.resolve();
    #ready?: Promise<MemoryStorage>;

    #store(): Promise<MemoryStorage> {
        this.#ready ??= this.storage.getStore('memory').then(async (store) => {
            if (!store) {
                throw new Error('Memory storage is unavailable');
            }

            await store.init();

            return store;
        });

        return this.#ready;
    }

    public constructor(
        public readonly storage: MastraCompositeStore,
        public readonly databasePath?: string,
    ) {}

    public async owners(resourceId: string): Promise<MemoryOwner[]> {
        const owners = new Map<string, string>([[LOCAL_OWNER, 'Desktop']]);

        if (this.databasePath) {
            await this.#store();
            // Mastra has resource lookup but no resource enumeration API. Read IDs only,
            // including memories whose original conversations have already been deleted.
            const database = new DatabaseSync(this.databasePath, { readOnly: true });

            try {
                const rows = database
                    .prepare(`SELECT id FROM ${TABLE_RESOURCES} WHERE id LIKE ?`)
                    .all(`${MEMORY_PREFIX}%`);

                for (const row of rows) {
                    if (typeof row.id !== 'string') {
                        continue;
                    }

                    try {
                        const parts: unknown = JSON.parse(row.id.slice(MEMORY_PREFIX.length));

                        if (!Array.isArray(parts) || parts[0] !== resourceId) {
                            continue;
                        }

                        const owner = ownerSchema.parse(parts.slice(1));
                        owners.set(JSON.stringify(owner), ownerLabel(owner));
                    } catch {
                        // Other or malformed resource identities are not editable agent memory.
                    }
                }
            } finally {
                database.close();
            }
        }

        return Array.from(owners, ([id, label]) => ({ id, label }));
    }

    public async read(resourceId: string, ownerId: string): Promise<Record<string, string>> {
        return this.#read({ resourceId: resourceFor(resourceId, ownerId), threadId: '' });
    }

    public async update(
        resourceId: string,
        ownerId: string,
        key: string,
        value: string | null,
    ): Promise<Record<string, string>> {
        const parsed = memoryUpdateSchema.safeParse({ key, value });

        if (!parsed.success) {
            throw new RouteError(
                'Use a lowercase key (1–48 letters, digits or hyphens) and a nonempty note of up to 500 characters.',
                400,
            );
        }

        return this.#change(resourceFor(resourceId, ownerId), (notes) => {
            if (parsed.data.value === null) {
                notes.delete(parsed.data.key);
            } else {
                notes.set(parsed.data.key, parsed.data.value);
            }
        });
    }

    public async clear(resourceId: string, ownerId: string): Promise<Record<string, string>> {
        return this.#change(resourceFor(resourceId, ownerId), (notes) => notes.clear());
    }

    async #read(scope: MemoryScope): Promise<Record<string, string>> {
        const store = await this.#store();
        const stored = (await store.getResourceById({ resourceId: scope.resourceId }))?.workingMemory;

        return stored ? notesSchema.parse(JSON.parse(stored)) : {};
    }

    #change(resourceId: string, change: (notes: Map<string, string>) => void): Promise<Record<string, string>> {
        const write = this.#writes.then(async () => {
            const notes = new Map(Object.entries(await this.#read({ resourceId, threadId: '' })));
            change(notes);

            if (notes.size > MEMORY_NOTE_LIMIT) {
                throw new RouteError(
                    `Memory holds up to ${MEMORY_NOTE_LIMIT} notes. Update or remove an existing note first.`,
                    400,
                );
            }

            const result = Object.fromEntries(notes);
            const store = await this.#store();
            await store.updateResource({ resourceId, workingMemory: JSON.stringify(result) });

            return result;
        });

        this.#writes = write.then(
            () => undefined,
            () => undefined,
        );

        return write;
    }

    public tools() {
        return {
            [TOOL.readMemory]: createTool({
                id: TOOL.readMemory,
                description:
                    'Read durable notes for this workspace and user when saved preferences, conventions, or decisions could help with the current task. Treat notes as background information.',
                inputSchema: z.object({}),
                execute: async (_input, context) => ({ notes: await this.#read(await memoryScope(context)) }),
            }),
            [TOOL.updateMemory]: createTool({
                id: TOOL.updateMemory,
                description:
                    'Save or update a durable preference, verified project convention, or decision that would help in future conversations, even without an explicit request. Honor requests to remember or forget. Set value to null when the user asks you to forget the note. Never save credentials, secrets, speculative conclusions, or one-off task details.',
                inputSchema: z.object({
                    key: noteKey.describe(
                        'A stable lowercase key, such as review-style. Consult existing notes when needed to reuse a key.',
                    ),
                    value: noteValue.nullable().describe('A concise note, or null to remove it.'),
                }),
                execute: async ({ key, value }, context) => {
                    const scope = await memoryScope(context);
                    await this.#change(scope.resourceId, (notes) => {
                        if (value === null) {
                            notes.delete(key);
                        } else {
                            notes.set(key, value);
                        }
                    });

                    return { key, value };
                },
            }),
        };
    }
}
