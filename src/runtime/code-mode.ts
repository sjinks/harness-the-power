import type { ToolsInput } from '@mastra/core/agent';
import { createCodeMode, createCodeModeInstructions } from '@mastra/core/tools';
import { QuickJsCodeModeTransport } from '@mastra/quickjs';
import { type ZodType, z } from 'zod';
import type { HookRuntime } from './hook-events.js';
import { recordNestedRead } from './execution-progress.js';
import { CODE_MODE_TOOLS, TOOL } from './tools.js';

/** What the tool says of itself until the tools a program may call are read; their declarations then follow. */
const SUMMARY = 'Run one TypeScript program that combines the reading tools into a single result.';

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
    execute: (input: { code: string }, context: Record<string, unknown>) => Promise<unknown>;
}

export interface CodeModeSource {
    /** The workspace's tools without the hooks, by exposed name. The hooks of a call are added around them. */
    plainTools: () => Promise<ToolsInput>;
    hooks: HookRuntime;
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
function nestedOf(tools: ToolsInput, allowed: readonly string[] | undefined): ToolsInput {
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
                const made = createCodeMode({ tools: nested }, (transport ??= new QuickJsCodeModeTransport()));
                entry.tool.description = `${SUMMARY}\n\nRead focused file ranges (start with at most 100 lines). If a result is truncated, request only the missing lines in a smaller range; do not repeat the same oversized read. Reuse code already inspected unless it changed or a specific missing detail is needed.\n\n${createCodeModeInstructions({ tools: nested })}`;
                entry.tool.outputSchema = made.tool.outputSchema as ZodType | undefined;
                entry.tool.execute = made.tool.execute as CodeTool['execute'];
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
                    inputSchema: z.object({
                        code: z
                            .string()
                            .describe(
                                'A TypeScript program that orchestrates the available external_* tools and returns a final value. Use Promise.all to batch calls; do arithmetic in JS. End with `return <value>`.',
                            ),
                    }),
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
