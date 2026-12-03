import type { AgentControllerRequestContext } from '@mastra/core/agent-controller';
import type { MastraCompositeStore } from '@mastra/core/storage';
import { type ToolExecuteContext, createTool } from '@mastra/core/tools';
import { Memory } from '@mastra/memory';
import { z } from 'zod';
import { scopeOf } from './hook-events.js';
import { FORKED_SUBAGENT } from './subagent-depth.js';
import { TOOL } from './tools.js';

const MAX_NOTES = 24;
const noteKey = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
const noteValue = z.string().trim().min(1).max(500);
const notesSchema = z.record(noteKey, noteValue);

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
    const conversation = await link.getThreadSetting('telegramConversation');
    // Existing Telegram threads use bot:user:mode. Keep memory across modes, and keep
    // the conversation resource unchanged so old threads still resume normally.
    const telegram = typeof conversation === 'string' && /^(\d+):(\d+):.+$/.exec(conversation);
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
    readonly #memory: Memory;
    #writes: Promise<void> = Promise.resolve();

    constructor(storage: MastraCompositeStore) {
        this.#memory = new Memory({ storage, options: { workingMemory: { enabled: true, scope: 'resource' } } });
    }

    async #read(scope: MemoryScope): Promise<Record<string, string>> {
        const stored = await this.#memory.getWorkingMemory(scope);
        return stored ? notesSchema.parse(JSON.parse(stored)) : {};
    }

    tools() {
        return {
            [TOOL.readMemory]: createTool({
                id: TOOL.readMemory,
                description:
                    'Read durable notes for this workspace and user. Look here for relevant preferences or previous project decisions.',
                inputSchema: z.object({}),
                execute: async (_input, context) => ({ notes: await this.#read(await memoryScope(context)) }),
            }),
            [TOOL.updateMemory]: createTool({
                id: TOOL.updateMemory,
                description:
                    'Save or replace one durable note when the user asks you to remember something or confirms it for future conversations. Set value to null when the user asks you to forget the note. Never save credentials, secrets, or one-off task details.',
                inputSchema: z.object({
                    key: noteKey.describe(
                        'A stable lowercase key, such as review-style. Read memory first to reuse existing keys.',
                    ),
                    value: noteValue.nullable().describe('A concise note, or null to remove it.'),
                }),
                execute: async ({ key, value }, context) => {
                    const scope = await memoryScope(context);
                    // Serialize the read-modify-write across concurrent turns and controller rebuilds.
                    const write = this.#writes.then(async () => {
                        const notes = new Map(Object.entries(await this.#read(scope)));
                        if (value === null) {
                            notes.delete(key);
                        } else {
                            notes.set(key, value);
                        }
                        if (notes.size > MAX_NOTES) {
                            throw new Error(
                                `Memory holds up to ${MAX_NOTES} notes. Update or remove an existing note first.`,
                            );
                        }
                        await this.#memory.updateWorkingMemory({
                            ...scope,
                            workingMemory: JSON.stringify(Object.fromEntries(notes)),
                        });
                        return { key, value };
                    });
                    this.#writes = write.then(
                        () => undefined,
                        () => undefined,
                    );
                    return write;
                },
            }),
        };
    }
}
