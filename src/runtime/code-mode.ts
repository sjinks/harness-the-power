import { randomUUID } from 'node:crypto';
import type { ToolsInput } from '@mastra/core/agent';
import { MASTRA_RESOURCE_ID_KEY, MASTRA_THREAD_ID_KEY, type RequestContext } from '@mastra/core/request-context';
import type { MastraCompositeStore } from '@mastra/core/storage';
import { createCodeMode, createCodeModeInstructions } from '@mastra/core/tools';
import { QuickJsCodeModeTransport } from '@mastra/quickjs';
import { type ZodType, z } from 'zod';
import type { HookRuntime } from './hook-events.js';
import { recordCodeModePage, recordNestedRead } from './execution-progress.js';
import { CODE_MODE_TOOLS, TOOL } from './tools.js';
import {
    type CodeOutcome,
    CodePageEvidenceIndex,
    PAGE_CHARACTERS,
    PREVIEW_CHARACTERS,
    codeModelOutput,
} from './code-mode-output.js';

/** What the tool says of itself until the tools a program may call are read; their declarations then follow. */
const SUMMARY = 'Run one TypeScript program that combines the reading tools into a single result.';

const MAX_CACHED_RESULTS = 16;
// Bound retained JSON text to 8 MiB in UTF-16, independently of the number of results.
const MAX_CACHED_RESULT_CHARACTERS = 4 * 1024 * 1024;
const codeInput = z.object({
    code: z
        .string()
        .optional()
        .describe(
            'TypeScript program calling available external_* tools. Batch independent calls with Promise.all; do arithmetic in JS. End with return <value> containing only decision-relevant evidence.',
        ),
    resultId: z
        .uuid()
        .optional()
        .describe(
            'Instead of code, specify the ID of an oversized program result in this conversation. Use an offset from its section index to read a hidden batch result without repeating the source reads.',
        ),
    offset: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe(
            'UTF-16 character offset into the stored JSON result; use its section index or nextOffset. Defaults to zero.',
        ),
});

type CodeInput = z.infer<typeof codeInput>;

interface CodeMessage {
    threadId?: string;
    resourceId?: string;
    content: { parts?: readonly unknown[] };
}

interface CodeContext extends Record<string, unknown> {
    // Plain core tools receive MastraToolInvocationOptions rather than ToolExecutionContext.
    requestContext?: RequestContext;
    getMessages?: () => readonly CodeMessage[];
    abortSignal?: AbortSignal;
}

/** Completed text only: failures and in-flight reads never occupy the cache. */
interface SerializedResult {
    text: string;
    evidence: CodePageEvidenceIndex;
}

class SerializedResultCache {
    readonly #entries = new Map<string, SerializedResult>();
    readonly #runs = new WeakMap<RequestContext, string>();
    #characters = 0;

    public key(context: CodeContext, resultId: string): string | undefined {
        const requestContext = context.requestContext;
        const threadId = requestContext?.get(MASTRA_THREAD_ID_KEY);
        const resourceId = requestContext?.get(MASTRA_RESOURCE_ID_KEY);

        if (typeof threadId === 'string' && threadId && typeof resourceId === 'string' && resourceId) {
            return JSON.stringify(['thread', resourceId, threadId, resultId]);
        }

        // Fresh subagents receive a new RequestContext per invocation. Partial or absent
        // identity has no shared cache: it can only read its own currently live messages.
        if (!requestContext || threadId !== undefined || resourceId !== undefined) {
            return undefined;
        }

        let run = this.#runs.get(requestContext);

        if (!run) {
            run = randomUUID();
            this.#runs.set(requestContext, run);
        }

        return JSON.stringify(['run', run, resultId]);
    }

    public get(key: string | undefined): SerializedResult | undefined {
        if (key === undefined) {
            return undefined;
        }

        const text = this.#entries.get(key);

        if (text !== undefined) {
            this.#entries.delete(key);
            this.#entries.set(key, text);
        }

        return text;
    }

    public remember(key: string | undefined, text: string): SerializedResult {
        const result = { text, evidence: new CodePageEvidenceIndex(text) };

        if (key === undefined) {
            return result;
        }

        const previous = this.#entries.get(key);

        if (previous !== undefined) {
            this.#entries.delete(key);
            this.#characters -= previous.text.length;
        }

        if (text.length > MAX_CACHED_RESULT_CHARACTERS) {
            return result;
        }

        for (const [oldest, value] of this.#entries) {
            if (
                this.#entries.size < MAX_CACHED_RESULTS &&
                this.#characters + text.length <= MAX_CACHED_RESULT_CHARACTERS
            ) {
                break;
            }

            this.#entries.delete(oldest);
            this.#characters -= value.text.length;
        }

        this.#entries.set(key, result);
        this.#characters += text.length;

        return result;
    }
}

function resultPage(resultId: string, offset: number, result: SerializedResult, context: CodeContext): CodeOutcome {
    const serialized = result.text;

    if (offset > serialized.length) {
        return { success: false, error: { message: 'Offset is beyond the complete result.' } };
    }

    // Offsets are UTF-16 character offsets into the JSON result. Avoid splitting a surrogate pair.
    let end = Math.min(offset + PAGE_CHARACTERS, serialized.length);

    if (end < serialized.length && /[\uD800-\uDBFF]/u.test(serialized[end - 1])) {
        end--;
    }

    const outcome: CodeOutcome = {
        success: true,
        resultId,
        page: {
            offset,
            nextOffset: end < serialized.length ? end : undefined,
            totalCharacters: serialized.length,
            text: serialized.slice(offset, end),
        },
    };

    recordCodeModePage(context.requestContext, outcome, result.evidence);

    return outcome;
}

async function readCodeResult(
    input: { resultId: string; offset: number },
    context: CodeContext,
    storage: MastraCompositeStore,
    cache: SerializedResultCache,
): Promise<CodeOutcome> {
    const unavailable = (): CodeOutcome => ({
        success: false,
        error: { message: 'Result is not available in this thread’s conversation history.' },
    });

    if (context.abortSignal?.aborted) {
        return unavailable();
    }

    const key = cache.key(context, input.resultId);
    const cached = cache.get(key);

    if (cached !== undefined) {
        return resultPage(input.resultId, input.offset, cached, context);
    }

    const threadId = context.requestContext?.get(MASTRA_THREAD_ID_KEY);
    const resourceId = context.requestContext?.get(MASTRA_RESOURCE_ID_KEY);
    const scoped = typeof threadId === 'string' && !!threadId && typeof resourceId === 'string' && !!resourceId;
    const resultFrom = (messages: readonly CodeMessage[]): CodeOutcome | undefined => {
        for (const message of messages) {
            if (
                scoped
                    ? message.threadId !== threadId || message.resourceId !== resourceId
                    : message.threadId || message.resourceId
            ) {
                continue;
            }

            for (const part of message.content.parts ?? []) {
                const invocation = (
                    part as { toolInvocation?: { toolName?: string; state?: string; result?: CodeOutcome } }
                ).toolInvocation;
                const outcome = invocation?.result;

                if (
                    invocation?.toolName !== TOOL.codeMode ||
                    invocation.state !== 'result' ||
                    outcome?.resultId !== input.resultId ||
                    outcome.page
                ) {
                    continue;
                }

                // Another cold reader may have completed while this one awaited storage.
                const serialized = cache.get(key) ?? cache.remember(key, JSON.stringify(outcome));

                return resultPage(input.resultId, input.offset, serialized, context);
            }
        }

        return undefined;
    };
    // Fresh, memoryless subagents have no persisted thread identity. Their run-local message list can
    // still contain their own result, but never look up durable records using a missing identity.
    const active = resultFrom(context.getMessages?.() ?? []);

    if (active) {
        return active;
    }

    if (scoped) {
        const memory = await storage.getStore('memory');

        // Scope every page to the trusted run identity; never accept a thread or resource from model input.
        if (memory && (await memory.getThreadById({ threadId, resourceId }))?.resourceId === resourceId) {
            for (let page = 0; ; page++) {
                if (context.abortSignal?.aborted) {
                    break;
                }

                const result = await memory.listMessages({
                    threadId,
                    resourceId,
                    page,
                    perPage: 50,
                    includeTotal: false,
                    orderBy: { field: 'createdAt', direction: 'DESC' },
                });

                if (context.abortSignal?.aborted) {
                    return unavailable();
                }

                const found = resultFrom(result.messages);

                if (found) {
                    return found;
                }

                if (!result.hasMore) {
                    break;
                }
            }
        }
    }

    return unavailable();
}

/** A tool as the workspace defines it, of which a program's call needs the description, the schema and the run. */
interface RawTool {
    description?: string;
    inputSchema?: ZodType;
    outputSchema?: ZodType;
    execute?: (args: unknown, context: Record<string, unknown>) => Promise<unknown>;
}

const executedArguments = new WeakMap<object, { value: unknown }>();

/** The Code Mode tool while it is built: filled in by {@link CodeMode.prepare}. */
interface CodeTool {
    id: string;
    description: string;
    inputSchema: ZodType;
    outputSchema?: ZodType;
    execute: (input: CodeInput, context: CodeContext) => Promise<unknown>;
    toModelOutput: typeof codeModelOutput;
}

export interface CodeModeSource {
    /** The workspace's tools without the hooks, by exposed name. The hooks of a call are added around them. */
    plainTools: () => Promise<ToolsInput>;
    hooks: HookRuntime;
    storage: MastraCompositeStore;
}

export interface CodeModeTools {
    /**
     * The tool for a run whose mode or agent has `allowed` as its tool list, or every tool when that is
     * `undefined`. It says so, `undefined`, when the list leaves no reading tool to call, or does not name the
     * tool at all.
     */
    toolFor: (allowed: readonly string[] | undefined) => ToolsInput[string] | undefined;
    /**
     * Reads the tools the programs may call, and has each tool describe them. Returns whether they were read; a
     * failure is not kept, and the next run asks again.
     */
    prepare: () => Promise<boolean>;
}

/**
 * The reading tools a program may call out of `tools`, and of those only what `allowed` leaves when it is a list.
 * Each has its arguments checked, as a converted tool would.
 */
function nestedOf(tools: Partial<ToolsInput>, allowed: readonly string[] | undefined): ToolsInput {
    const nested: ToolsInput = {};

    for (const name of CODE_MODE_TOOLS) {
        const tool = tools[name];

        if (tool && (!allowed || allowed.includes(name))) {
            nested[name] = tool;
        }
    }

    return nested;
}

/** The arguments of a call are checked as a converted tool checks them, which a call from a program would skip. */
function checked(name: string, tool: RawTool): RawTool {
    const { inputSchema, execute } = tool;

    if (typeof execute !== 'function' || !inputSchema?.safeParse) {
        return tool;
    }

    return {
        ...tool,
        execute: async (args, context) => {
            const effective = executedArguments.get(context);

            if (effective) {
                effective.value = args;
            }

            const parsed = inputSchema.safeParse(args);

            if (!parsed.success) {
                const problems = parsed.error.issues
                    .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
                    .join('; ');

                throw new Error(`Invalid input for tool "${name}": ${problems}`);
            }

            if (effective) {
                effective.value = parsed.data;
            }

            return execute.call(tool, parsed.data, context);
        },
    };
}

/** Record post-hook outcomes using the validated arguments that actually reached the executor. */
function recorded(name: string, tool: RawTool): RawTool {
    const { execute } = tool;

    if (!execute) {
        return tool;
    }

    return {
        ...tool,
        execute: async (args, context) => {
            const callContext = { ...context };
            const effective = { value: args };
            executedArguments.set(callContext, effective);

            try {
                const result = await execute.call(tool, args, callContext);
                recordNestedRead(context.requestContext, name, effective.value, result);

                return result;
            } catch (error) {
                recordNestedRead(context.requestContext, name, effective.value, {
                    error: error instanceof Error ? { name: error.name, message: error.message } : String(error),
                });

                throw error;
            } finally {
                executedArguments.delete(callContext);
            }
        },
    };
}

/** The program runs in an interpreter of its own, in-process: one serves every controller. */
let transport: QuickJsCodeModeTransport | undefined;

/**
 * Mastra's Code Mode for the tools of a workspace: one tool through which the model writes a TypeScript program
 * that calls the reading tools as `external_*` functions and returns one result.
 *
 * The program runs in a QuickJS interpreter compiled to WebAssembly, which is a boundary of its own: it has no
 * file, network or process access, and can do nothing beyond calling those tools. So the tool needs no approval,
 * and nothing that writes or runs is given to it.
 */
export function createCodeModeTools(source: CodeModeSource): CodeModeTools {
    const tools = new Map<string, { allowed: readonly string[] | undefined; tool: CodeTool }>();
    const resultCache = new SerializedResultCache();
    let prepared = false;
    let preparing: Promise<void> | undefined;

    const prepare = async (): Promise<boolean> => {
        if (prepared) {
            return true;
        }

        preparing ??= (async () => {
            const plain = await source.plainTools();

            for (const entry of tools.values()) {
                const validated = Object.fromEntries(
                    Object.entries(plain).map(([name, tool]) => [name, checked(name, tool as RawTool)]),
                ) as ToolsInput;
                const hooked = nestedOf(source.hooks.nestedTools(validated), entry.allowed);
                // Observe the final hook result, while validation remains immediately around the raw executor.
                const nested = Object.fromEntries(
                    Object.entries(hooked).map(([name, tool]) => [name, recorded(name, tool as RawTool)]),
                ) as ToolsInput;

                transport ??= new QuickJsCodeModeTransport();
                const made = createCodeMode({ tools: nested }, transport);
                entry.tool.description = `${SUMMARY}\n\nRead focused file ranges (start with at most 100 lines). Return only useful results; avoid logging whole files. If a nested read is truncated, request missing lines in a smaller range. Large program results are shown as bounded previews with a section index for returned arrays and objects. Use resultId and a section offset to retrieve a hidden batch member, then nextOffset to continue, without rerunning the program or rereading the files.\n\n${createCodeModeInstructions({ tools: nested })}`;
                // Keep the native execution and schema validation, with an additive page-result shape.
                entry.tool.outputSchema = z.object({
                    success: z.boolean(),
                    result: z.unknown().optional(),
                    logs: z.array(z.string()).optional(),
                    error: z
                        .object({ message: z.string(), name: z.string().optional(), line: z.number().optional() })
                        .optional(),
                    resultId: z.string().optional(),
                    page: z
                        .object({
                            offset: z.number(),
                            nextOffset: z.number().optional(),
                            totalCharacters: z.number(),
                            text: z.string(),
                        })
                        .optional(),
                });

                entry.tool.execute = async (input, context) => {
                    if (input.resultId && input.code === undefined) {
                        return readCodeResult(
                            { resultId: input.resultId, offset: input.offset ?? 0 },
                            context,
                            source.storage,
                            resultCache,
                        );
                    }

                    if (input.code === undefined || input.resultId || input.offset !== undefined) {
                        return {
                            success: false,
                            error: { message: 'Specify either code or resultId with an optional offset.' },
                        };
                    }

                    const outcome = await (
                        made.tool.execute as (input: { code: string }, context: CodeContext) => Promise<CodeOutcome>
                    )({ code: input.code }, context);

                    // Keep retrieval metadata last; evidence comparisons recognize its paged JSON suffix.
                    return JSON.stringify(outcome).length > PREVIEW_CHARACTERS
                        ? { ...outcome, resultId: randomUUID() }
                        : outcome;
                };
            }

            prepared = true;
        })().finally(() => {
            preparing = undefined;
        });
        // A failure is not kept: the next run asks again.
        await preparing.catch(() => undefined);

        return prepared;
    };

    const toolFor = (allowed: readonly string[] | undefined): ToolsInput[string] | undefined => {
        if (allowed && !allowed.includes(TOOL.codeMode)) {
            return undefined;
        }

        const key = JSON.stringify(allowed ?? null);
        let entry = tools.get(key);

        if (!entry) {
            entry = {
                allowed,
                tool: {
                    id: TOOL.codeMode,
                    description: SUMMARY,
                    inputSchema: codeInput,
                    toModelOutput: codeModelOutput,
                    execute: async () => {
                        throw new Error('The Code Mode tool is not ready: the tools a program may call were not read.');
                    },
                },
            };
            tools.set(key, entry);
            // A tool asked for after the others were described is described with them on the next run.
            prepared = false;
        }

        return entry.tool;
    };

    return { toolFor, prepare };
}
