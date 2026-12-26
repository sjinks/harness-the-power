import { randomUUID } from 'node:crypto';
import { Agent, type ToolsInput } from '@mastra/core/agent';
import type {
    AgentControllerEvent,
    AgentControllerRequestContext,
    AgentControllerSubagent,
} from '@mastra/core/agent-controller';
import type { Mastra } from '@mastra/core/mastra';
import type { InputProcessor } from '@mastra/core/processors';
import { MASTRA_RESOURCE_ID_KEY, MASTRA_THREAD_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { type ToolExecuteContext, createTool } from '@mastra/core/tools';
import { type Workspace, createWorkspaceTools } from '@mastra/core/workspace';
import { z } from 'zod';
import type { SubagentUsage } from '../shared/token-usage.js';
import { createChatGptAffinity } from './chatgpt-affinity.js';
import { NATIVE_EXECUTION_MAX_STEPS } from './execution-progress.js';
import {
    type AgentScope,
    type CallScope,
    type Execute,
    HookRuntime,
    contextOfSubagent,
    scopeOf,
} from './hook-events.js';
import { reasoningProviderOptions, subagentReasoningEffort, validateEffort } from './reasoning.js';
import { skillsGuidance } from './skills-guidance.js';
import { contextWithin, mayDelegate } from './subagent-depth.js';
import { SUBAGENT_USAGE, addModelUsage, subagentUsage } from './token-usage.js';
import { GENERIC_SUBAGENT_ID, TOOL } from './tools.js';
import { firstNonEmpty } from './util.js';

const chatGptAffinity = createChatGptAffinity();
export const DELEGATING_MODEL_ID = 'htpDelegatingModelId';

/** What an agent that delegates needs from the controller to start another agent the controller's way. */
export interface NestedSubagentHost {
    /** The tools the controller shares with subagents, carrying the hooks of that path. */
    controllerTools: () => ToolsInput;
    /** The workspace of the controller, whose tools a subagent uses. */
    workspace: () => Workspace | undefined;
    /** The enabled user skills of the controller, merged with workspace skills by the agent. */
    userSkillDirs: string[];
    /** The controller's Mastra, which a run has to be registered with to reach the model gateways. */
    mastra: () => Mastra | undefined;
    /** The model a subagent runs on: the one its definition names, else the one the run that started it uses. */
    modelId: (definition: AgentControllerSubagent, requestContext: RequestContext) => string | undefined;
    reasoningOverride?: (modelId: string) => string[] | undefined;
    executionMaxSteps: () => number;
    genericWorkspaceTools: (starter: DelegatingAgent, requestContext: RequestContext) => Promise<string[]>;
    genericProcessors: InputProcessor[];
    /** The hooks of a `subagent` call, which a nested start runs itself. */
    hooks: HookRuntime;
}

/** A subagent definition as the harness knows it, with the scope of the file it was read from, which its hooks key on. */
export interface NestedSubagentDefinition extends AgentControllerSubagent {
    scope: 'user' | 'workspace';
}

/** An agent that is given a `subagent` tool of its own, which starts only what the agent's file allows. */
export interface DelegatingAgent {
    id: string;
    name: string;
    description: string;
    scope: 'user' | 'workspace';
    /** True for an agent running as a subagent, which puts what it starts one layer below the first. */
    isSubagent: boolean;
    workspaceTools?: readonly string[];
}

export interface FreshSubagentInput {
    task: string;
    modelId?: string;
    reasoningEffort?: string;
    maxSteps?: number;
}

export const subagentMaxSteps = z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
        'Maximum model steps for a fresh run. Can lower the configured limit. Custom agents default to the session step budget.',
    );

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** The tools that `names` keeps of `tools`. */
function pick(tools: ToolsInput, names: Set<string>): ToolsInput {
    return Object.fromEntries(Object.entries(tools).filter(([name]) => names.has(name)));
}

function separateTool(tools: ToolsInput, name: string): { selected?: ToolsInput[string]; remaining: ToolsInput } {
    const { [name]: selected, ...remaining } = tools;
    return { selected, remaining };
}

/** The text a run that was stopped leaves: what it had answered by then. */
function abortedText(partial: string): string {
    return partial ? `[Aborted by user]\n\nPartial output:\n${partial}` : '[Aborted by user]';
}

/** The request context a tool call runs with. Mastra always gives one; an empty one stands in if it did not. */
function requestContextOf(context: ToolExecuteContext<unknown>): RequestContext {
    const requestContext: unknown = context.requestContext;
    return requestContext instanceof RequestContext ? requestContext : new RequestContext([]);
}

type ControllerLink = AgentControllerRequestContext & { sandboxThreadId?: string };

/** The controller's link in the context of a run: what lets the run report to the stream of its session. */
function controllerLinkOf(context: RequestContext): ControllerLink | undefined {
    const link: unknown = context.get('controller');
    return typeof link === 'object' && link !== null ? (link as ControllerLink) : undefined;
}

/** Nested model calls are outside the main transcript and can reuse its tool call IDs. */
function callIdOf(context: ToolExecuteContext<unknown> | null | undefined, nested: boolean): string {
    const toolCallId = (context as { agent?: { toolCallId?: unknown } } | null | undefined)?.agent?.toolCallId;
    return !nested && typeof toolCallId === 'string' && toolCallId ? toolCallId : `subagent:${randomUUID()}`;
}

/**
 * How the `subagent` tool describes the agents it may start. A session's agent whose file lists the agents it may
 * start would otherwise have Mastra's tool, which starts any of them, so the first line says what its file allows.
 */
function descriptionOf(starter: DelegatingAgent, agents: readonly NestedSubagentDefinition[]): string {
    const opening = 'Delegate a focused task to one subagent, which runs on its own and returns its findings as text.';
    const first = starter.isSubagent
        ? opening
        : `${opening} This agent's file allows it to start ${agents.map((agent) => agent.name).join(', ')} only.`;
    const listed = agents.map((agent) => `- **${agent.id}** (${agent.name}): ${agent.description}`).join('\n');
    return `${first}

Agents that may be started:
${listed}

Call list_subagent_models to discover model IDs and supported reasoning settings. Omit modelId to use the agent file model or, if absent, the session model.

Write a self-contained task: the subagent does not see this conversation.`;
}

/**
 * The request context of a run that `starter` is about to start: the starter's, kept off its thread as Mastra keeps
 * its own subagents, naming the agent that is about to run and, under a subagent, one layer deeper.
 */
function runContext(
    parent: RequestContext,
    starter: DelegatingAgent,
    target: NestedSubagentDefinition,
): RequestContext {
    const within = starter.isSubagent ? contextWithin(parent, { id: starter.id, name: starter.name }) : parent;
    const agent: AgentScope = {
        id: target.id,
        name: target.name,
        description: target.description,
        scope: target.scope,
        type: target.id,
    };
    const context = new RequestContext(contextOfSubagent(within, agent).entries());
    const link = controllerLinkOf(context);
    if (link) {
        context.set('controller', {
            ...link,
            // Keep sandbox ownership tied to the chat without attaching the subagent to its transcript.
            sandboxThreadId: link.sandboxThreadId ?? link.threadId ?? undefined,
            threadId: null,
            resourceId: '',
        });
    }
    context.delete(MASTRA_THREAD_ID_KEY);
    context.delete(MASTRA_RESOURCE_ID_KEY);
    return context;
}

/**
 * A subagent's own tools for a run about to start in `context`. At the depth limit its `subagent` tool is withheld
 * rather than refused on call, so that the model does not spend a step on it.
 */
function ownToolsOf(definition: NestedSubagentDefinition, context: RequestContext): ToolsInput {
    const { selected: agentTool, remaining: others } = separateTool({ ...(definition.tools ?? {}) }, TOOL.subagent);
    return agentTool && mayDelegate(context) ? { [TOOL.subagent]: agentTool, ...others } : others;
}

/**
 * Runs one subagent definition the way the controller runs one, and returns the text it answered with. `model`,
 * when the call names one, is what the run uses in place of the agent's own. The run is reported to the
 * controller's stream as the controller reports its own subagents, so that it shows in the transcript.
 */
async function runSubagent(
    starter: DelegatingAgent,
    definition: NestedSubagentDefinition,
    input: FreshSubagentInput,
    host: NestedSubagentHost,
    context: ToolExecuteContext<unknown>,
    stats: SubagentUsage,
    toolCallId: string,
): Promise<{ content: string; isError: boolean }> {
    const { task, reasoningEffort } = input;
    const parent = requestContextOf(context);
    const requestContext = runContext(parent, starter, definition);
    requestContext.set(SUBAGENT_USAGE, stats);
    const override = input.modelId?.trim();
    if (override && !/^[^/\s]+\/\S+$/u.test(override)) {
        throw new Error(
            'Model override must be an exact provider-qualified ID. Call list_subagent_models to discover IDs.',
        );
    }
    const modelId = firstNonEmpty(override, host.modelId(definition, requestContext));
    if (!modelId) {
        throw new Error(
            `Subagent "${definition.name}" has no model to run on: its file names none that is available, and neither does the session.`,
        );
    }
    requestContext.set(DELEGATING_MODEL_ID, modelId);
    const overrideEfforts = host.reasoningOverride?.(modelId);
    if (reasoningEffort !== undefined) {
        validateEffort(modelId, reasoningEffort, overrideEfforts);
    }
    stats.modelId = modelId;
    const reasoningOptions = reasoningProviderOptions(modelId, { modelId, effort: reasoningEffort }, overrideEfforts);
    const affinity = chatGptAffinity(modelId, requestContext);
    const providerOptions = affinity ? { ...reasoningOptions, htp: { chatGptSessionId: affinity } } : reasoningOptions;
    const tools: ToolsInput = {
        ...pick(host.controllerTools(), new Set(definition.allowedControllerTools ?? [])),
        ...ownToolsOf(definition, requestContext),
    };
    const workspace = host.workspace();
    const generic = definition.id === GENERIC_SUBAGENT_ID;
    // Mastra builds the workspace's tools itself. Their names are read here only to hide those left out of the run.
    const workspaceToolNames =
        workspace && (generic || definition.allowedWorkspaceTools)
            ? new Set(Object.keys(await createWorkspaceTools(workspace, { requestContext: parent, workspace })))
            : undefined;
    const prepareStep = workspaceToolNames
        ? async ({ tools }: { tools?: Record<string, unknown> }) => {
              const allowed = new Set(
                  generic ? await host.genericWorkspaceTools(starter, parent) : definition.allowedWorkspaceTools,
              );
              return {
                  activeTools: Object.keys(tools ?? {}).filter(
                      (name) => !workspaceToolNames.has(name) || allowed.has(name),
                  ),
              };
          }
        : undefined;
    const run = new Agent({
        id: `subagent-${definition.id}`,
        name: `${definition.name} Subagent`,
        instructions: definition.instructions,
        model: modelId,
        tools,
        workspace,
        skills: host.userSkillDirs,
        skillsFormat: 'markdown',
        mastra: host.mastra(),
        inputProcessors: generic ? [...host.genericProcessors, skillsGuidance] : [skillsGuidance],
    });
    const link = controllerLinkOf(requestContext);
    const emit = (event: AgentControllerEvent): void => link?.emitEvent?.(event);
    const configuredMaxSteps = definition.maxSteps ?? host.executionMaxSteps();
    const maxSteps = Math.min(
        configuredMaxSteps || NATIVE_EXECUTION_MAX_STEPS,
        input.maxSteps ?? NATIVE_EXECUTION_MAX_STEPS,
    );
    const agentType = definition.id;
    const startedAt = Date.now();
    emit({ type: 'subagent_start', toolCallId, agentType, task, modelId, forked: false });
    let partial = '';
    let steps = 0;
    let stopCause: string | undefined;
    let finishReason: string | undefined;
    try {
        const abortSignal = scopeOf(parent).signal;
        const response = await run.stream(task, {
            maxSteps,
            stopWhen: definition.stopWhen,
            abortSignal,
            requireToolApproval: false,
            requestContext,
            ...(providerOptions && { providerOptions }),
            ...(prepareStep && { prepareStep }),
        });
        for await (const chunk of response.fullStream) {
            if (chunk.type === 'step-finish') {
                steps++;
                const payload: Partial<typeof chunk.payload> = chunk.payload;
                addModelUsage(stats.usage, payload.output?.usage);
            } else if (chunk.type === 'finish') {
                stopCause = chunk.payload.stopCause;
                finishReason = chunk.payload.stepResult.reason;
            } else if (chunk.type === 'text-delta') {
                partial += chunk.payload.text;
                emit({ type: 'subagent_text_delta', toolCallId, agentType, textDelta: chunk.payload.text });
            } else if (chunk.type === 'tool-call') {
                emit({
                    type: 'subagent_tool_start',
                    toolCallId,
                    agentType,
                    subToolName: chunk.payload.toolName,
                    subToolArgs: chunk.payload.args,
                });
            } else if (chunk.type === 'tool-result' || chunk.type === 'tool-error') {
                emit({
                    type: 'subagent_tool_end',
                    toolCallId,
                    agentType,
                    subToolName: chunk.payload.toolName,
                    subToolResult: chunk.type === 'tool-error' ? messageOf(chunk.payload.error) : chunk.payload.result,
                    isError: chunk.type === 'tool-error' || chunk.payload.isError === true,
                });
            }
        }
        const aborted = abortSignal?.aborted;
        const output = aborted ? abortedText(partial) : (await response.getFullOutput()).text || partial;
        const exhausted = !aborted && stopCause === 'max_steps';
        const reason = [stopCause, finishReason].filter(Boolean).join(', ') || 'unknown';
        let text = output || `The subagent returned no text (observed steps: ${steps}, stop reason: ${reason}).`;
        if (exhausted) {
            text = `The subagent reached its ${maxSteps}-step limit (observed steps: ${steps}).`;
            if (output) {
                text += `\n\nPartial output:\n${output}`;
            }
        }
        emit({
            type: 'subagent_end',
            toolCallId,
            agentType,
            result: text,
            isError: exhausted,
            durationMs: Date.now() - startedAt,
        });
        return { content: text, isError: exhausted };
    } catch (error) {
        emit({
            type: 'subagent_end',
            toolCallId,
            agentType,
            result: messageOf(error),
            isError: true,
            durationMs: Date.now() - startedAt,
        });
        throw error;
    }
}

export async function runFreshSubagent(
    starter: DelegatingAgent,
    definition: NestedSubagentDefinition,
    input: FreshSubagentInput,
    host: NestedSubagentHost,
    context: ToolExecuteContext<unknown>,
    toolCallId = callIdOf(context, starter.isSubagent),
): Promise<{ content: string; isError: boolean; subagentUsage: SubagentUsage }> {
    const stats = subagentUsage(definition.name);
    try {
        const result = await runSubagent(starter, definition, input, host, context, stats, toolCallId);
        return { ...result, subagentUsage: stats };
    } catch (error) {
        return {
            content: `Subagent "${definition.name}" failed: ${messageOf(error)}`,
            isError: true,
            subagentUsage: stats,
        };
    } finally {
        const parentStats = requestContextOf(context).get<typeof SUBAGENT_USAGE, SubagentUsage | undefined>(
            SUBAGENT_USAGE,
        );
        parentStats?.children.push(stats);
    }
}

/**
 * The `subagent` tool of an agent whose file allows the agent tool. It starts only the agents that agent may start,
 * which is what a list inside `Agent(type)` names. Mastra builds its own `subagent` tool for a session's agent only,
 * one that starts any agent, and gives none to a subagent.
 */
export function createNestedSubagentTool(
    starter: DelegatingAgent,
    mayStart: readonly NestedSubagentDefinition[],
    host: NestedSubagentHost,
): ToolsInput[string] {
    const ids = mayStart.map((agent) => agent.id);
    return createTool({
        id: TOOL.subagent,
        description: descriptionOf(starter, mayStart),
        inputSchema: z.object({
            agentType: z.string().describe(`Type of subagent to start. One of: ${ids.join(', ')}`),
            task: z
                .string()
                .describe(
                    'Clear, self-contained description of what the subagent should do. The subagent cannot see this conversation.',
                ),
            modelId: z
                .string()
                .optional()
                .describe(
                    'Exact provider-qualified model ID; call list_subagent_models for choices. If omitted, use the agent file model, otherwise the session model.',
                ),
            reasoningEffort: subagentReasoningEffort,
            maxSteps: subagentMaxSteps,
        }),
        execute: async (input, context: ToolExecuteContext<unknown> | null | undefined) => {
            const definition = mayStart.find((agent) => agent.id === input.agentType);
            if (!definition) {
                return {
                    content: `"${input.agentType}" is not one of the agents this one may start: ${ids.join(', ')}.`,
                    isError: true,
                };
            }
            // A stop hook can call start again for the same tool invocation.
            const toolCallId = callIdOf(context, starter.isSubagent);
            const start: Execute = async (args, context) => {
                // The hooks may add context in front of the task, so it is read from the arguments they pass on.
                const passed: { task?: unknown; modelId?: unknown; reasoningEffort?: unknown } =
                    typeof args === 'object' && args !== null ? args : {};
                return runFreshSubagent(
                    starter,
                    definition,
                    {
                        task: typeof passed.task === 'string' ? passed.task : '',
                        modelId: typeof passed.modelId === 'string' ? passed.modelId : undefined,
                        reasoningEffort:
                            typeof passed.reasoningEffort === 'string' ? passed.reasoningEffort : undefined,
                        maxSteps: input.maxSteps,
                    },
                    host,
                    context as ToolExecuteContext<unknown>,
                    toolCallId,
                );
            };
            // Mastra runs a subagent's steps without the hooks processor, so a nested start runs the hooks itself.
            const scope: CallScope = scopeOf(context?.requestContext);
            return scope.agent
                ? host.hooks.subagentCall(scope, input, context ?? {}, start)
                : start(input, context ?? {});
        },
    });
}
