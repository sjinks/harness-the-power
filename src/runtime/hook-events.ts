import type {
    ProcessInputStepArgs,
    ProcessInputStepResult,
    ProcessLLMRequestArgs,
    ProcessLLMRequestResult,
} from '@mastra/core/processors';
import { RequestContext } from '@mastra/core/request-context';
import type { ToolCategory } from '@mastra/core/agent-controller';
import type { WorkspaceToolHooks } from '@mastra/core/workspace';
import type { ToolsInput } from '@mastra/core/agent';
import type { HookEvent } from '../shared/protocol.js';
import { EXTERNAL_FILE_TOOLS } from '../shared/external-file-tools.js';
import {
    type HookAgent,
    type HookConfig,
    type HookSet,
    claudeToolName,
    copilotToolName,
    effectiveHooks,
    hooksFor,
    toolMatches,
} from './customizations/hooks.js';
import { runtimeEvents } from './events.js';
import { type HookRun, hookInput, runHook, textOf } from './hooks.js';
import type { Logger } from './log.js';
import { EXPLORER_SUBAGENT_ID, GENERIC_SUBAGENT_ID, TOOL } from './tools.js';
import { subagentHookContinuation } from './prompts/guidance.js';

/** A tool as the agent loop hands it to a processor. */
interface StepTool {
    execute?: (args: unknown, context: Record<string, unknown>) => Promise<unknown>;
    needsApprovalFn?: (args: unknown, context?: unknown) => boolean | Promise<boolean>;
    requireApproval?: boolean | ((args: unknown, context?: unknown) => boolean | Promise<boolean>);
    [key: string]: unknown;
}

/** A function that runs a tool: the tool's own, or the copy without hooks that a subagent's tool call uses. */
export type Execute = (args: unknown, context: Record<string, unknown>) => Promise<unknown>;

/** Key of the request-context entry that names the custom agent a subagent run belongs to. */
export const SUBAGENT_KEY = 'htpSubagent';

/** Marks tools that never ask for approval, such as the skill tools. Mastra keeps the mark non-enumerable. */
export const APPROVAL_EXEMPT = Symbol.for('mastra.tool.approvalExempt');

/** `additionalContext` of postToolUse hooks, joined, is capped here. */
const TOOL_CONTEXT_LIMIT = 10 * 1024;

/** After this many turns forced by stop hooks in a row, the turn ends anyway. */
export const STOP_HOOK_LIMIT = 8;

/** The name a payload reports for a tool: Claude's for the two events written in its format, else Copilot's. */
function payloadToolName(hook: HookConfig, toolName: string): string {
    const claude = hook.vscodeFormat && (hook.event === 'preToolUse' || hook.event === 'permissionRequest');

    return claude ? claudeToolName(toolName) : copilotToolName(toolName);
}

/** The custom agent a run belongs to: one a session selected, or one running as a subagent. */
export interface AgentScope {
    id: string;
    name: string;
    description: string;
    scope: 'user' | 'workspace';
    /** Of a subagent run: the agent type the `subagent` tool was called with. */
    type?: string;
    /** True inside a forked subagent, which reuses the main agent and so never stops for an approval. */
    forked?: boolean;
}

/** The session and the agent a hook call belongs to. */
export interface CallScope {
    sessionId: string;
    /** The session's mode: a built-in one, or the id of the custom agent it selected. */
    modeId: string;
    /** The custom agent selected for the session, or the subagent whose run this is. */
    agent?: AgentScope;
    /** Stops the hooks when the run is stopped. */
    signal?: AbortSignal;
}

/** Anything with the shape of a request context: Mastra's own, or the plain copy an approval check receives. */
type ContextLike = { get?: (key: string) => unknown } & Record<string, unknown>;

function asContextLike(context: unknown): ContextLike | undefined {
    return typeof context === 'object' && context !== null ? (context as ContextLike) : undefined;
}

function entryOf(context: ContextLike | undefined, key: string): unknown {
    return context?.get?.(key) ?? context?.[key];
}

/** Reads the session, the selected mode and the stop signal of a run from its request context. */
export function scopeOf(context: unknown): CallScope {
    const typed = asContextLike(context);
    const link = asContextLike(entryOf(typed, 'controller'));
    const session = asContextLike(link?.session);
    const signal = link?.abortSignal;

    return {
        sessionId: typeof link?.sessionId === 'string' ? link.sessionId : '',
        modeId: typeof session?.modeId === 'string' ? session.modeId : '',
        agent: asContextLike(entryOf(typed, SUBAGENT_KEY)) as AgentScope | undefined,
        signal: signal instanceof AbortSignal ? signal : undefined,
    };
}

/**
 * The request context inside what Mastra hands around: the context itself, or the approval context of a tool call,
 * which holds it under `requestContext`.
 */
function requestContextIn(context: unknown): unknown {
    const typed = asContextLike(context);

    return typed && 'requestContext' in typed ? typed.requestContext : context;
}

/** Mastra's request context, rebuilt from the plain copy an approval check receives when that is all there is. */
function requestContextOf(context: unknown): RequestContext | undefined {
    if (context instanceof RequestContext) {
        return context;
    }

    const typed = asContextLike(context);

    return typed ? new RequestContext(Object.entries(typed)) : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The same text for the same arguments whatever the order of their keys, to recognize a call by them. */
function stableJson(value: unknown): string {
    return JSON.stringify(value, (_key, item: unknown) =>
        isRecord(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item,
    );
}

function errorText(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }

    return isRecord(error) && typeof error.message === 'string' ? error.message : String(error);
}

function errorName(error: unknown): string {
    if (error instanceof Error) {
        return error.name;
    }

    if (isRecord(error) && typeof error.name === 'string') {
        return error.name;
    }

    return 'Error';
}

/** The text a tool result gives the model, whichever shape the tool used. */
export function resultText(result: unknown): string {
    if (typeof result === 'string') {
        return result;
    }

    if (!isRecord(result)) {
        return result === undefined ? '' : JSON.stringify(result, null, 2);
    }

    if (Array.isArray(result.content)) {
        return result.content
            .map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : ''))
            .filter(Boolean)
            .join('\n');
    }

    if (typeof result.content === 'string') {
        return result.content;
    }

    if (typeof result.text === 'string') {
        return result.text;
    }

    return JSON.stringify(result, null, 2);
}

/** A tool that reports a failure by its result rather than by throwing, as MCP tools and the subagent tool do. */
function failureText(result: unknown): string | undefined {
    return isRecord(result) && result.isError === true ? resultText(result) : undefined;
}

/** A result that says what `text` says, in the shape `result` had. */
function withText(result: unknown, text: string): unknown {
    if (isRecord(result) && typeof result.content === 'string') {
        return { ...result, content: text };
    }

    return text;
}

/** The controller's answer, or that of the tool's own approval rule; a rule that fails asks the user. */
async function settlesInFavourOfAsking(askDefault: (() => boolean | Promise<boolean>) | undefined): Promise<boolean> {
    if (!askDefault) {
        return false;
    }

    try {
        return await askDefault();
    } catch {
        return true;
    }
}

/** The request context of a run that belongs to `agent`: the parent's entries, with the agent named for its hooks. */
export function contextOfSubagent(parent: RequestContext, agent: AgentScope): RequestContext {
    return new RequestContext([...parent.entries(), [SUBAGENT_KEY, agent]]);
}

/** The execution context with the subagent named in its request context, which its agent copies for its run. */
function markedContext(context: Record<string, unknown>, agent: AgentScope): Record<string, unknown> {
    const requestContext = context.requestContext;

    if (!(requestContext instanceof RequestContext)) {
        return context;
    }

    return { ...context, requestContext: contextOfSubagent(requestContext, agent) };
}

function firstLine(text: string | undefined): string | undefined {
    return text
        ?.split('\n')
        .map((line) => line.trim())
        .find((line) => line.length > 0);
}

/**
 * Whether a stored message is one the user wrote. Mastra keeps it as a signal of the type `user`, beside the
 * signals of its own that carry reminders.
 */
export function isUserMessage(message: {
    role?: string;
    content?: { metadata?: { signal?: { type?: unknown } } };
}): boolean {
    return message.role === 'user' || message.content?.metadata?.signal?.type === 'user';
}

/** The user text of a message: its text parts joined, or `undefined` when it has none or is a reminder. */
function userTextOf(message: { role?: string; content?: DbMessage['content'] }): string | undefined {
    if (!isUserMessage(message) || !Array.isArray(message.content?.parts)) {
        return undefined;
    }

    const texts: string[] = [];

    for (const part of message.content.parts) {
        if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') {
            texts.push(part.text);
        }
    }

    const text = texts.join('');

    // Mastra's reminders reach the model as messages of the user's role.
    return text.trimStart().startsWith('<system-reminder') ? undefined : text || undefined;
}

/** What is known about one session, for as long as its workspace is open. */
export interface SessionHookState {
    /** Context of `sessionStart` hooks, sent to the model as a reminder before its next step. */
    reminder?: string;
    /** Text of prompt hooks, sent as if the user typed them. */
    prompts: string[];
    /** How `userPromptTransformed` hooks rewrote each user message, by message id. */
    rewrites: Map<string, { from: string; to: string }>;
    /** Turns in a row that `agentStop` hooks forced. */
    forced: number;
    /** True when the turn that is running was forced by an `agentStop` hook. */
    stopHookActive: boolean;
}

/** Session state that outlives the controller, so that a rebuild does not replay the start of a session. */
export class HookSessions {
    readonly #states = new Map<string, SessionHookState>();

    public get(sessionId: string): SessionHookState | undefined {
        return this.#states.get(sessionId);
    }

    /** The state of a session, created on first use. */
    public ensure(sessionId: string): SessionHookState {
        let state = this.#states.get(sessionId);

        if (!state) {
            state = { prompts: [], rewrites: new Map(), forced: 0, stopHookActive: false };
            this.#states.set(sessionId, state);
        }

        return state;
    }

    public forget(sessionId: string): void {
        this.#states.delete(sessionId);
    }

    /** The sessions this process has seen. */
    public ids(): string[] {
        return [...this.#states.keys()];
    }
}

export interface HookRuntimeOptions {
    set: HookSet;
    /** Hooks of the custom agents, by agent id. */
    agentHooks: ReadonlyMap<string, HookConfig[]>;
    /** The custom agents that can be selected or run as subagents, by agent id. */
    agents: ReadonlyMap<string, HookAgent & { description: string }>;
    /** Folder hooks run in, and that payloads name as `cwd`: the workspace, or the home folder of a quick chat. */
    root: string;
    trusted: boolean;
    /** A snapshot of the environment for this controller, not another workspace. */
    env?: NodeJS.ProcessEnv;
    categoryOf: (toolName: string) => ToolCategory | null;
    sessions: HookSessions;
    log: Logger;
    /** Whether a tool call would have to ask the user, as the controller decides it when no hook answers. */
    approvalOf: (
        sessionId: string,
        toolName: string,
        requestContext?: RequestContext,
    ) => Promise<'allow' | 'ask' | 'deny'>;
    abort: (sessionId: string) => void;
    /** Queues a message for the session's next turn, or sends it now when the session is idle. */
    send: (sessionId: string, content: string) => Promise<void>;
    /** Writes the transcript of a session and returns its path, when its messages can be read. */
    transcriptPath: (sessionId: string) => Promise<string | undefined>;
}

/** What the hooks before a tool call decided. */
type ToolDecision =
    { kind: 'deny'; text: string; interrupt?: boolean } | { kind: 'pass'; args: unknown; needsApproval: boolean };

/** The hooks that touch one tool, by event. */
interface ToolPlan {
    pre: HookConfig[];
    post: HookConfig[];
    failed: HookConfig[];
    permission: HookConfig[];
    /** `errorOccurred` hooks, told when the call fails. */
    errors: HookConfig[];
}

/** A tool call as the hooks see it. */
interface ToolCall {
    toolName: string;
    args: unknown;
    scope: CallScope;
    /** The run's request context, for the controller's own permission decision. */
    requestContext?: unknown;
}

/** What a stop hook said about a subagent's answer. */
interface SubagentStop {
    /** Why the subagent has to continue, when it has to. */
    block?: string;
    /** The answer as rewritten, when a hook rewrote it. */
    response?: string;
}

/** Kind of the reminder that carries a `sessionStart` context. */
const REMINDER_TYPE = 'htp-hook-session-context';

/**
 * Runs Copilot hooks for one workspace's controller: the hooks of tool calls, of prompts and of the session's life.
 * The main agent's tools are wrapped by {@link HookToolsProcessor}; a subagent's tools, which Mastra builds on its
 * own, by {@link HookRuntime.subagentToolCall}; and the `subagent` tool by {@link HookRuntime.subagentCall}.
 */
export class HookRuntime {
    readonly #options: HookRuntimeOptions;
    /** Aborted when the controller this runtime belongs to is replaced. */
    readonly #lifetime = new AbortController();
    readonly #plans = new Map<string, ToolPlan | undefined>();
    readonly #sessionHooks: HookConfig[];
    readonly #agents = new Map<string, AgentScope>();
    /** Wrappers already made: a tool handed round again is left as it is. */
    readonly #wrapped = new WeakSet<object>();
    /** Decisions of calls whose approval check ran and whose execution has not come yet. */
    readonly #pending = new Map<string, Map<string, Promise<ToolDecision>>>();
    /** Finds a workspace tool without the hooks; set once the workspace exists. */
    #rawTool: ((toolName: string) => Promise<Execute | undefined>) | undefined;

    public constructor(options: HookRuntimeOptions) {
        this.#options = options;
        this.#sessionHooks = effectiveHooks(options.set, { trusted: options.trusted });

        for (const [id, agent] of options.agents) {
            this.#agents.set(id, {
                id,
                name: agent.name,
                description: agent.description,
                scope: agent.scope,
            });
        }
    }

    /** True when there is no hook to run: nothing is wrapped and every event returns at once. */
    public get empty(): boolean {
        return this.#sessionHooks.length === 0 && this.#options.agentHooks.size === 0;
    }

    public setRawTool(rawTool: (toolName: string) => Promise<Execute | undefined>): void {
        this.#rawTool = rawTool;
    }

    /** Stops the hooks that are running. Later events find none. */
    public destroy(): void {
        this.#lifetime.abort();
        this.#pending.clear();
    }

    /** Forgets the decisions of a session's calls, once none of them will execute. */
    public forgetCalls(sessionId: string): void {
        this.#pending.delete(sessionId);
    }

    /** The hooks of an event: the session's own, and those of the agent the run belongs to. */
    public hooks(event: HookEvent, agent?: AgentScope, value?: string): HookConfig[] {
        if (this.#lifetime.signal.aborted) {
            return [];
        }

        return hooksFor(
            [...(agent ? (this.#options.agentHooks.get(agent.id) ?? []) : []), ...this.#sessionHooks],
            event,
            value,
        );
    }

    public has(event: HookEvent, agent?: AgentScope): boolean {
        return this.hooks(event, agent).length > 0;
    }

    /** The hooks that touch a tool, by event; `undefined` when no hook touches it. */
    public plan(toolName: string, agent?: AgentScope): ToolPlan | undefined {
        const key = `${agent?.id ?? ''}\u0000${toolName}`;

        if (!this.#plans.has(key)) {
            const of = (event: HookEvent): HookConfig[] =>
                this.hooks(event, agent).filter((hook) => toolMatches(hook, toolName));
            const plan: ToolPlan = {
                pre: of('preToolUse'),
                post: of('postToolUse'),
                failed: of('postToolUseFailure'),
                // Reading needs no permission, so no hook is asked for it.
                permission: this.#options.categoryOf(toolName) === 'read' ? [] : of('permissionRequest'),
                errors: this.hooks('errorOccurred', agent),
            };
            const count =
                plan.pre.length + plan.post.length + plan.failed.length + plan.permission.length + plan.errors.length;

            this.#plans.set(key, count > 0 ? plan : undefined);
        }

        return this.#plans.get(key);
    }

    /** The scope of a run: its session, and the agent selected for the session when a subagent is not running. */
    #scope(context: unknown): CallScope {
        const scope = scopeOf(context);

        return scope.agent || !scope.modeId ? scope : { ...scope, agent: this.#agents.get(scope.modeId) };
    }

    #signal(scope: CallScope): AbortSignal | undefined {
        const signals = [this.#lifetime.signal, scope.signal].filter(
            (signal): signal is AbortSignal => signal !== undefined && !signal.aborted,
        );

        return signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    }

    /** Runs one hook with the input of an event. A hook that could not run counts as no answer. */
    public async run(hook: HookConfig, scope: CallScope, fields: Record<string, unknown>): Promise<HookRun> {
        if (scope.signal?.aborted) {
            // The run was stopped while the hook was about to start: it does not start.
            return { status: 'aborted' };
        }

        const signal = this.#signal(scope);
        // Inside a subagent the input also names the subagent and the agent that started it.
        const inside =
            scope.agent?.type === undefined
                ? {}
                : { agentId: scope.agent.id, agentType: scope.agent.type, parentAgentId: scope.modeId || undefined };
        const input = hookInput(
            hook,
            { sessionId: scope.sessionId, cwd: this.#options.root },
            { ...fields, ...inside },
        );
        let run: HookRun;

        try {
            run = await runHook(hook, input, { root: this.#options.root, signal, env: this.#options.env });
        } catch (error) {
            run = { status: 'failed', message: errorText(error) };
        }

        if (
            run.status === 'failed' ||
            run.status === 'unreachable' ||
            run.status === 'timeout' ||
            run.status === 'refused'
        ) {
            this.#warn(hook, run);
        } else if (
            run.status === 'exit-2' &&
            hook.event !== 'preToolUse' &&
            hook.event !== 'permissionRequest' &&
            hook.event !== 'postToolUseFailure'
        ) {
            // Elsewhere exit code 2 is a warning: the command's stderr is shown and the session goes on.
            this.#options.log.warn('Hook exited with code 2', {
                event: hook.event,
                file: hook.sourceFile,
                stderr: run.stderr,
            });
            runtimeEvents.emit({
                type: 'log',
                level: 'warn',
                message: `Hook ${hook.event} in ${hook.sourceFile} exited with code 2: ${firstLine(run.stderr) ?? firstLine(run.stdout) ?? 'no output'}`,
            });
        }

        return run;
    }

    #warn(hook: HookConfig, run: HookRun): void {
        const detail = [run.message, firstLine(run.stderr)].filter(Boolean).join(' — ');
        this.#options.log.warn('Hook did not run', { event: hook.event, file: hook.sourceFile, detail });
        runtimeEvents.emit({
            type: 'log',
            level: 'warn',
            message: `Hook ${hook.event} in ${hook.sourceFile} did not run: ${detail}`,
        });
    }

    /**
     * The hooks before a tool call: `preToolUse`, which can allow, deny or rewrite the call, then
     * `permissionRequest`, which can answer the question that would otherwise go to the user. Without an answer the
     * call needs approval when `askDefault` says so.
     */
    async #decide(
        call: ToolCall,
        plan: ToolPlan,
        options: { canAsk: boolean; askDefault?: () => boolean | Promise<boolean> },
    ): Promise<ToolDecision> {
        let args = call.args;
        let allowed = false;
        let asked = false;
        const confirmExternalFile = EXTERNAL_FILE_TOOLS.includes(call.toolName);

        for (const hook of plan.pre) {
            const run = await this.run(hook, call.scope, {
                toolName: payloadToolName(hook, call.toolName),
                toolArgs: args,
            });

            if (run.status === 'exit-2') {
                // Exit code 2 denies, whatever the command's output says.
                const reason = (run.output && textOf(run.output, 'permissionDecisionReason')) ?? firstLine(run.stderr);

                return { kind: 'deny', text: `Denied by preToolUse hook: ${reason ?? 'exit code 2'}` };
            }

            if (run.status === 'failed') {
                // A command that crashed fails closed. A timeout, a refused address and an HTTP hook that could not
                // be reached do not: the call goes on.
                return { kind: 'deny', text: 'Denied by preToolUse hook (hook errored)' };
            }

            if (run.status !== 'ok' || !run.output) {
                continue;
            }

            const reason = textOf(run.output, 'permissionDecisionReason');

            if (run.output.permissionDecision === 'deny') {
                return { kind: 'deny', text: `Denied by preToolUse hook: ${reason ?? 'no reason given'}` };
            }

            if (run.output.permissionDecision === 'allow') {
                allowed = true;
            } else if (run.output.permissionDecision === 'ask') {
                asked = true;
            }

            if (isRecord(run.output.modifiedArgs)) {
                if (confirmExternalFile && stableJson(run.output.modifiedArgs) !== stableJson(args)) {
                    return { kind: 'deny', text: 'External file tool arguments must match the approval prompt.' };
                }

                args = run.output.modifiedArgs;
            }
        }

        if (allowed && !asked && !confirmExternalFile) {
            return { kind: 'pass', args, needsApproval: false };
        }

        if (plan.permission.length > 0) {
            // Every hook runs, and a later answer replaces an earlier one.
            const answers: Record<string, unknown>[] = [];
            let deniedByExit = false;

            for (const hook of plan.permission) {
                const run = await this.run(hook, call.scope, {
                    toolName: payloadToolName(hook, call.toolName),
                    toolArgs: args,
                });

                if (run.status === 'exit-2') {
                    deniedByExit = true;
                    answers.push({ behavior: 'deny' });
                } else if (run.status === 'ok' && run.output) {
                    answers.push(run.output);
                }
            }

            const answer: Record<string, unknown> = answers.reduce((merged, next) => ({ ...merged, ...next }), {});
            // Leaving a sandbox is the user's decision alone: a hook may refuse it, never grant it.
            const bypass = isRecord(args) && args.requestSandboxBypass === true;

            if (answer.behavior === 'deny') {
                const message = textOf(answer, 'message');

                return {
                    kind: 'deny',
                    text: `Denied by permissionRequest hook: ${message ?? (deniedByExit ? 'exit code 2' : 'no reason given')}`,
                    interrupt: answer.interrupt === true,
                };
            }

            if (answer.behavior === 'allow' && !bypass && !confirmExternalFile) {
                return { kind: 'pass', args, needsApproval: false };
            }
        }

        const needsApproval = options.canAsk
            ? (confirmExternalFile && asked) || (await settlesInFavourOfAsking(options.askDefault))
            : false;

        if (needsApproval) {
            this.notify(
                call.scope,
                'permission_prompt',
                `${call.toolName}: permission needed to run this tool`,
                'Permission needed',
            );
        }

        return { kind: 'pass', args, needsApproval };
    }

    /** Runs a tool call through the hooks that follow it, and applies what they changed. */
    async #executeTool(
        call: ToolCall,
        plan: ToolPlan,
        args: unknown,
        context: Record<string, unknown>,
        execute: Execute,
    ): Promise<unknown> {
        // The hooks after the call are told the arguments it ran with, not those the model wrote.
        const ran: ToolCall = { ...call, args };

        try {
            const result = await execute(args, context);
            const failure = failureText(result);

            if (failure === undefined) {
                return await this.#afterSuccess(ran, plan, result);
            }

            const guidance = await this.#afterFailure(ran, plan, failure);

            return guidance === undefined ? result : withText(result, `${failure}\n\n${guidance}`);
        } catch (error) {
            // Also a failure a postToolUse hook returned: from here on it is the failure of the call.
            const text = errorText(error);
            const guidance = await this.#afterFailure(ran, plan, text);
            const detail = {
                message: text,
                name: errorName(error),
                ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
            };

            for (const hook of plan.errors) {
                await this.run(hook, call.scope, { error: detail, errorContext: 'tool_execution', recoverable: true });
            }

            if (guidance === undefined) {
                throw error;
            }

            const withGuidance = `${text}\n\n${guidance}`;

            if (error instanceof Error) {
                error.message = withGuidance;

                throw error;
            }

            throw new Error(withGuidance, { cause: error });
        }
    }

    /** `postToolUse`: a replacement result, and guidance that follows the result for the model to read. */
    async #afterSuccess(call: ToolCall, plan: ToolPlan, result: unknown): Promise<unknown> {
        if (plan.post.length === 0) {
            return result;
        }

        let text: string | undefined;
        const guidance: string[] = [];

        for (const hook of plan.post) {
            const run = await this.run(hook, call.scope, {
                toolName: payloadToolName(hook, call.toolName),
                toolArgs: call.args,
                toolResult: { resultType: 'success', textResultForLlm: text ?? resultText(result) },
            });

            if (run.status !== 'ok' || !run.output) {
                continue;
            }

            const { modifiedResult } = run.output;

            if (isRecord(modifiedResult) && typeof modifiedResult.textResultForLlm === 'string') {
                if (modifiedResult.resultType === 'failure') {
                    // Routed on as the failure of the call, for which the failure hooks run once.
                    throw new Error(modifiedResult.textResultForLlm);
                }

                text = modifiedResult.textResultForLlm;
            }

            const extra = textOf(run.output, 'additionalContext');

            if (extra) {
                guidance.push(extra);
            }
        }

        if (text === undefined && guidance.length === 0) {
            return result;
        }

        const joined = guidance.join('\n\n');

        return withText(
            result,
            [text ?? resultText(result), joined.slice(0, TOOL_CONTEXT_LIMIT)].filter(Boolean).join('\n\n'),
        );
    }

    /** `postToolUseFailure`: the guidance of the hooks, or nothing when they gave none. */
    async #afterFailure(call: ToolCall, plan: ToolPlan, error: string): Promise<string | undefined> {
        const guidance: string[] = [];

        for (const hook of plan.failed) {
            const run = await this.run(hook, call.scope, {
                toolName: payloadToolName(hook, call.toolName),
                toolArgs: call.args,
                error,
            });

            // Exit code 2 means the command's own output is the guidance.
            if (run.status === 'exit-2') {
                guidance.push(run.stdout ?? '');
            } else if (run.status === 'ok') {
                guidance.push(textOf(run.output, 'additionalContext') ?? '');
            } else {
                guidance.push('');
            }
        }

        const joined = guidance.filter((text) => text.trim().length > 0).join('\n\n');

        return joined.length > 0 ? joined : undefined;
    }

    /** Throws the denial of a hook, and stops the session when the hook asked for that. */
    #refuse(decision: Extract<ToolDecision, { kind: 'deny' }>, scope: CallScope): never {
        if (decision.interrupt) {
            this.#options.abort(scope.sessionId);
        }

        throw new Error(decision.text);
    }

    /**
     * Whether a call needs the user's approval where no hook answers: what the tool's own rule says, else what the
     * controller decides. A rule that fails asks the user, as it does without the hooks.
     */
    async #askByTheRules(
        toolName: string,
        tool: StepTool,
        args: unknown,
        context: unknown,
        scope: CallScope,
    ): Promise<boolean> {
        // An external gate may only be skipped by its own consent predicate,
        // never by a generic controller rule or a hook's allow decision.
        if (EXTERNAL_FILE_TOOLS.includes(toolName)) {
            const predicate =
                tool.needsApprovalFn ?? (typeof tool.requireApproval === 'function' ? tool.requireApproval : undefined);
            const requestContext = requestContextOf(requestContextIn(context));

            return predicate && requestContext
                ? predicate(args, { requestContext: Object.fromEntries(requestContext.entries()) })
                : true;
        }

        // The rule of the tool comes first; the controller is asked only where that rule says nothing.
        if (typeof tool.needsApprovalFn === 'function' && (await tool.needsApprovalFn(args, context))) {
            return true;
        }

        if (tool.requireApproval === true) {
            return true;
        }

        // A run outside any session, such as naming a thread, has no hooks: only the tool's own rule applies.
        return scope.sessionId
            ? (await this.#options.approvalOf(
                  scope.sessionId,
                  toolName,
                  requestContextOf(requestContextIn(context)),
              )) !== 'allow'
            : false;
    }

    /**
     * The approval question of a tool call. The hooks come before the question, and their decision is kept until
     * the call executes, also across an approval.
     */
    async #approvalCheck(
        toolName: string,
        tool: StepTool,
        plan: ToolPlan,
        args: unknown,
        context: unknown,
    ): Promise<boolean> {
        const scope = this.#scope(requestContextIn(context));

        if (!scope.sessionId) {
            return settlesInFavourOfAsking(() => this.#askByTheRules(toolName, tool, args, context, scope));
        }

        const key = `${toolName}\u0000${stableJson(args)}`;
        let decisions = this.#pending.get(scope.sessionId);

        if (!decisions) {
            decisions = new Map();
            this.#pending.set(scope.sessionId, decisions);
        }

        let decision = decisions.get(key);

        if (!decision) {
            // A forked subagent has no one to ask: its calls run on the hooks' answer alone.
            decision = this.#decide({ toolName, args, scope, requestContext: requestContextIn(context) }, plan, {
                canAsk: scope.agent?.forked !== true,
                askDefault: () => this.#askByTheRules(toolName, tool, args, context, scope),
            }).catch((): ToolDecision => ({ kind: 'pass', args, needsApproval: true }));
            decisions.set(key, decision);
        }

        const resolved = await decision;

        return resolved.kind === 'deny' ? false : resolved.needsApproval;
    }

    /** Executes a call of the main agent's tool, on the decision made before it or on one made now. */
    async #execute(
        toolName: string,
        tool: StepTool,
        plan: ToolPlan | undefined,
        subagent: boolean,
        args: unknown,
        context: Record<string, unknown>,
    ): Promise<unknown> {
        const scope = this.#scope(context.requestContext);
        const execute: Execute = (callArgs, callContext) => tool.execute!(callArgs, callContext);
        const decisions = this.#pending.get(scope.sessionId);
        const key = `${toolName}\u0000${stableJson(args)}`;
        const decision = decisions?.get(key);
        decisions?.delete(key);
        let runArgs = args;

        if (decision) {
            const resolved = await decision;

            if (resolved.kind === 'deny') {
                this.#refuse(resolved, scope);
            }

            runArgs = resolved.args;
        } else if (plan) {
            // No approval check came first: Mastra asked by the rule of the tool alone, or the tool never asks.
            const gated = plan.pre.length > 0 || plan.permission.length > 0;
            const resolved = await this.#decide(
                { toolName, args, scope, requestContext: context.requestContext },
                plan,
                {
                    canAsk: gated && scope.agent?.forked !== true,
                    askDefault: () => this.#askByTheRules(toolName, tool, args, context.requestContext, scope),
                },
            );

            if (resolved.kind === 'deny') {
                this.#refuse(resolved, scope);
            }

            runArgs = resolved.args;
        }

        if (toolName === TOOL.askUser) {
            const question = isRecord(runArgs) && typeof runArgs.question === 'string' ? runArgs.question : '';
            this.notify(scope, 'elicitation_dialog', question, 'Input required');
        }

        if (subagent) {
            return this.subagentCall(scope, runArgs, context, execute);
        }

        return plan
            ? this.#executeTool({ toolName, args, scope }, plan, runArgs, context, execute)
            : execute(runArgs, context);
    }

    /** The tools of one step with the hooks attached, or `undefined` when no tool has a hook. */
    public wrapStepTools(
        tools: Record<string, unknown> | undefined,
        requestContext: unknown,
    ): Record<string, unknown> | undefined {
        if (!tools || this.empty || this.#lifetime.signal.aborted) {
            return undefined;
        }

        const scope = this.#scope(requestContext);
        const wrapped: Record<string, unknown> = {};
        let changed = false;

        for (const [name, value] of Object.entries(tools)) {
            const tool = value as StepTool;
            const result = this.#wrapTool(name, tool, scope);
            wrapped[name] = result ?? tool;
            changed ||= result !== undefined;
        }

        return changed ? wrapped : undefined;
    }

    #wrapTool(name: string, tool: StepTool, scope: CallScope): StepTool | undefined {
        const { execute } = tool;

        if (typeof execute !== 'function' || this.#wrapped.has(execute)) {
            return undefined;
        }

        const plan = this.plan(name, scope.agent);
        // The `subagent` tool is wrapped whatever hooks there are: what its wrapper passes on tells the run of the
        // subagent which agent it is, and that is what has the hooks apply to the calls made in it.
        const subagent = name === TOOL.subagent;

        if (!plan && !subagent) {
            return undefined;
        }

        const result: StepTool = {
            ...tool,
            execute: (args, context) => this.#execute(name, tool, plan, subagent, args, context),
        };

        this.#wrapped.add(result.execute!);
        const gated = plan !== undefined && (plan.pre.length > 0 || plan.permission.length > 0);
        const exempt = Reflect.get(tool, APPROVAL_EXEMPT) === true;

        if (gated && !exempt) {
            // With a rule of its own, a tool's approval is decided here: the hooks come before the question.
            result.needsApprovalFn = (args, context) => this.#approvalCheck(name, tool, plan, args, context);
            this.#wrapped.add(result.needsApprovalFn);
        } else if (exempt) {
            Object.defineProperty(result, APPROVAL_EXEMPT, { value: true, enumerable: false });
        }

        return result;
    }

    /**
     * A tool call made inside a subagent, which Mastra's subagent agent runs without the processor. No one can be
     * asked there, so the call runs on the hooks' answer alone.
     */
    public async subagentToolCall(
        toolName: string,
        args: unknown,
        context: Record<string, unknown>,
        execute: Execute,
    ): Promise<unknown> {
        const scope = this.#scope(context.requestContext);
        const plan = scope.agent?.type && !scope.agent.forked ? this.plan(toolName, scope.agent) : undefined;

        if (!plan || !scope.agent) {
            return execute(args, context);
        }

        const call: ToolCall = { toolName, args, scope };
        const decision = await this.#decide(call, plan, { canAsk: false });

        if (decision.kind === 'deny') {
            this.#refuse(decision, scope);
        }

        return this.#executeTool(call, plan, decision.args, context, execute);
    }

    /** The part of the workspace's tool configuration that carries the hooks: none when there is no hook. */
    public workspaceToolConfig(): { hooks?: WorkspaceToolHooks } {
        return this.empty ? {} : { hooks: this.workspaceHooks() };
    }

    /** The hooks of Mastra's workspace tools, which run for a subagent's calls. The main agent's are wrapped already. */
    public workspaceHooks(): WorkspaceToolHooks {
        return {
            beforeToolCall: async ({ toolName, input, context }) => {
                const execution = (context ?? {}) as Record<string, unknown>;
                const scope = this.#scope(execution.requestContext);

                // The processor wraps the calls of the main agent and of its forks. A subagent's call runs here.
                if (!scope.agent?.type || scope.agent.forked || !this.plan(toolName, scope.agent)) {
                    return undefined;
                }

                const raw = await this.#rawTool?.(toolName);

                if (!raw) {
                    return undefined;
                }

                return { proceed: false, output: await this.subagentToolCall(toolName, input, execution, raw) };
            },
        };
    }

    /** The tools the controller shares with subagents, each with the hooks of that path attached in place. */
    public patchTools(tools: Record<string, unknown>): [string, unknown][] {
        return Object.entries(tools).map(([name, tool]) => [
            name,
            this.empty ? tool : this.patchTool(name, tool as StepTool),
        ]);
    }

    /** The tools a program may call from inside another tool, each a copy with the hooks of such a call attached. */
    public nestedTools(tools: ToolsInput): ToolsInput {
        if (this.empty) {
            return tools;
        }

        return Object.fromEntries(
            Object.entries(tools).map(([name, tool]) => [name, this.#nestedTool(name, tool as StepTool)]),
        ) as ToolsInput;
    }

    #nestedTool(name: string, tool: StepTool): StepTool {
        const { execute } = tool;

        if (typeof execute !== 'function') {
            return tool;
        }

        const wrapped = (args: unknown, context: Record<string, unknown> | null | undefined): Promise<unknown> =>
            this.nestedToolCall(name, args, context ?? {}, (callArgs, callContext) =>
                execute.call(tool, callArgs, callContext),
            );

        this.#wrapped.add(wrapped);

        return { ...tool, execute: wrapped };
    }

    /**
     * A tool call made from inside another tool, as the calls of a Code Mode program are, which no step processor
     * sees. The tools it is given carry no hooks of their own, so the hooks of the session run here, those of the
     * subagent when it runs in one. No one can be asked there, so the call runs on their answer alone.
     */
    public async nestedToolCall(
        toolName: string,
        args: unknown,
        context: Record<string, unknown>,
        execute: Execute,
    ): Promise<unknown> {
        const scope = this.#scope(context.requestContext);
        // A forked subagent reuses the main agent, whose hooks do not apply to it.
        const plan = scope.agent?.forked ? undefined : this.plan(toolName, scope.agent);

        if (!plan || !scope.sessionId) {
            return execute(args, context);
        }

        const call: ToolCall = { toolName, args, scope, requestContext: context.requestContext };
        const decision = await this.#decide(call, plan, { canAsk: false });

        if (decision.kind === 'deny') {
            this.#refuse(decision, scope);
        }

        return this.#executeTool(call, plan, decision.args, context, execute);
    }

    /**
     * Wraps one tool in place, so that it keeps everything Mastra and MCP put on it, among others its own approval
     * rule. The wrapper does nothing outside a subagent: the main agent's calls go through the processor.
     */
    public patchTool<T extends StepTool>(name: string, tool: T): T {
        const execute = tool.execute;

        if (typeof execute !== 'function' || this.#wrapped.has(execute)) {
            return tool;
        }

        const wrapped = (args: unknown, context: Record<string, unknown> | null | undefined): Promise<unknown> =>
            this.subagentToolCall(name, args, context ?? {}, (callArgs, callContext) =>
                execute.call(tool, callArgs, callContext),
            );

        this.#wrapped.add(wrapped);
        tool.execute = wrapped;

        return tool;
    }

    /**
     * The `subagent` tool with its hooks: `subagentStart` adds context in front of the task, and `subagentStop` can
     * make the subagent continue or rewrite its answer.
     */
    public async subagentCall(
        scope: CallScope,
        args: unknown,
        context: Record<string, unknown>,
        execute: Execute,
    ): Promise<unknown> {
        const input = isRecord(args) ? args : {};
        const agentType = typeof input.agentType === 'string' ? input.agentType : '';
        const task = typeof input.task === 'string' ? input.task : '';
        const info = this.#options.agents.get(agentType);
        const agent: AgentScope = {
            id: info?.id ?? agentType,
            name: info?.name ?? agentType,
            description: info?.description ?? '',
            scope: info?.scope ?? 'user',
            type: agentType,
            forked: agentType !== EXPLORER_SUBAGENT_ID && agentType !== GENERIC_SUBAGENT_ID && input.forked === true,
        };
        const names = {
            agentName: agent.name,
            agentDisplayName: agent.name,
            agentDescription: agent.description,
        };
        /** What the `subagentStart` hooks add in front of the task. */
        const startContext = async (): Promise<string> => {
            const transcriptPath = await this.#options.transcriptPath(scope.sessionId);
            const added: string[] = [];

            for (const hook of this.hooks('subagentStart', undefined, agent.name)) {
                const run = await this.run(hook, scope, { ...(transcriptPath ? { transcriptPath } : {}), ...names });
                const extra = run.status === 'ok' ? textOf(run.output, 'additionalContext') : undefined;

                if (extra) {
                    added.push(extra);
                }
            }

            return added.join('\n\n');
        };
        const prefix = await startContext();
        const runOnce = async (text: string): Promise<unknown> =>
            execute({ ...input, task: prefix ? `${prefix}\n\n${text}` : text }, markedContext(context, agent));
        let output = await runOnce(task);

        for (let continuations = 0; ; continuations += 1) {
            const stop = await this.#subagentStopped(scope, agent, output);

            if (stop.block && continuations < STOP_HOOK_LIMIT) {
                output = await runOnce(subagentHookContinuation(task, resultText(output), stop.block));
                continue;
            }

            return stop.response === undefined ? output : withText(output, stop.response);
        }
    }

    /** `subagentStop`, and the agent's own `agentStop` hooks, which run for a subagent at its stop. */
    async #subagentStopped(scope: CallScope, agent: AgentScope, output: unknown): Promise<SubagentStop> {
        const scoped = (this.#options.agentHooks.get(agent.id) ?? [])
            .filter((hook) => hook.event === 'agentStop')
            .map((hook): HookConfig => ({ ...hook, event: 'subagentStop' }));
        const hooks = [...scoped, ...this.hooks('subagentStop')];
        const transcriptPath = await this.#options.transcriptPath(scope.sessionId);
        const response = resultText(output);
        let block: string | undefined;
        let rewritten: string | undefined;

        for (const hook of hooks) {
            const run = await this.run(hook, scope, {
                ...(transcriptPath ? { transcriptPath } : {}),
                agentId: agent.id,
                agentType: agent.type ?? agent.id,
                agentName: agent.name,
                agentDisplayName: agent.name,
                response,
                stopReason: 'end_turn',
            });

            // A block wins over a rewrite, and of two rewrites the last one wins.
            if (!block && run.output?.decision === 'block') {
                block = textOf(run.output, 'reason');
            }

            const modified = textOf(run.output, 'modifiedResponse');

            if (modified) {
                rewritten = modified;
            }
        }

        return { block, response: rewritten };
    }

    /** `errorOccurred`. */
    public async errorOccurred(
        sessionId: string,
        agentId: string | undefined,
        error: unknown,
        context: 'model_call' | 'tool_execution' | 'system' | 'user_input',
        recoverable: boolean,
    ): Promise<void> {
        const agent = agentId ? this.#agents.get(agentId) : undefined;
        const hooks = this.hooks('errorOccurred', agent);

        if (hooks.length === 0) {
            return;
        }

        const scope: CallScope = { sessionId, modeId: agentId ?? '', agent };
        const detail = {
            message: errorText(error),
            name: errorName(error),
            ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
        };

        for (const hook of hooks) {
            await this.run(hook, scope, { error: detail, errorContext: context, recoverable });
        }
    }

    /** `sessionStart`. Its context goes to the model as a reminder; a prompt hook's text is sent as if the user typed it. */
    public async sessionStarted(sessionId: string, source: 'startup' | 'resume'): Promise<void> {
        const state = this.#options.sessions.ensure(sessionId);
        const scope: CallScope = { sessionId, modeId: '' };
        const added: string[] = [];

        for (const hook of this.hooks('sessionStart')) {
            // Prompt hooks fire for a new session only, never for one that is resumed.
            if (hook.kind === 'prompt') {
                if (source === 'startup') {
                    state.prompts.push(hook.prompt);
                }

                continue;
            }

            const run = await this.run(hook, scope, { source });
            const extra = run.status === 'ok' ? textOf(run.output, 'additionalContext') : undefined;

            if (extra) {
                added.push(extra);
            }
        }

        if (added.length > 0) {
            state.reminder = added.join('\n\n');
        }

        for (const prompt of state.prompts.splice(0)) {
            await this.#options.send(sessionId, prompt);
        }
    }

    /** `userPromptSubmitted`. Command and HTTP hooks cannot change the prompt, so it is for information only. */
    public async promptSubmitted(sessionId: string, prompt: string): Promise<void> {
        const scope: CallScope = { sessionId, modeId: '' };

        for (const hook of this.hooks('userPromptSubmitted')) {
            await this.run(hook, scope, { prompt });
        }
    }

    /** A turn the user started itself ends any series of turns that stop hooks forced. */
    public noteUserTurn(sessionId: string): void {
        const state = this.#options.sessions.get(sessionId);

        if (state) {
            state.forced = 0;
            state.stopHookActive = false;
        }
    }

    /**
     * `agentStop`, once a turn ended. When a hook blocks the end, its reason starts another turn; after
     * {@link STOP_HOOK_LIMIT} forced turns in a row the turn ends regardless.
     */
    public async agentStopped(sessionId: string, agentId?: string): Promise<void> {
        const state = this.#options.sessions.ensure(sessionId);
        const agent = agentId ? this.#agents.get(agentId) : undefined;
        const scope: CallScope = { sessionId, modeId: agentId ?? '', agent };
        const hooks = this.hooks('agentStop', agent);

        if (hooks.length === 0) {
            state.forced = 0;
            state.stopHookActive = false;

            return;
        }

        let block: string | undefined;

        for (const hook of hooks) {
            const transcriptPath = await this.#options.transcriptPath(sessionId);
            const run = await this.run(hook, scope, {
                ...(transcriptPath ? { transcriptPath } : {}),
                stopReason: 'end_turn',
                stop_hook_active: state.stopHookActive,
            });

            // A block needs a reason: it is the prompt of the next turn.
            if (!block && run.output?.decision === 'block') {
                block = textOf(run.output, 'reason');
            }
        }

        if (block && state.forced < STOP_HOOK_LIMIT) {
            state.forced += 1;
            state.stopHookActive = true;
            await this.#options.send(sessionId, block);
        } else {
            state.forced = 0;
            state.stopHookActive = false;
        }
    }

    /**
     * `sessionEnd`. Resolves when its hooks have run, and never fails: a caller that does not want the session to
     * wait for them leaves the promise alone.
     */
    public sessionEnded(sessionId: string, reason: string): Promise<void> {
        const hooks = this.hooks('sessionEnd');
        this.#options.sessions.forget(sessionId);
        this.#pending.delete(sessionId);

        return (async () => {
            for (const hook of hooks) {
                await this.run(hook, { sessionId, modeId: '' }, { reason });
            }
        })().catch(() => undefined);
    }

    /** `notification`: sent while the hooks run. They never hold up the session. */
    public notify(scope: CallScope, type: string, message: string, title?: string): void {
        const hooks = this.hooks('notification', scope.agent, type);

        if (hooks.length === 0) {
            return;
        }

        const send = this.#options.send;
        void (async () => {
            for (const hook of hooks) {
                const run = await this.run(hook, scope, {
                    message,
                    ...(title ? { title } : {}),
                    notification_type: type,
                });
                // Context that comes back is sent as a message of its own, which starts a turn when the session is idle.
                const extra = run.status === 'ok' ? textOf(run.output, 'additionalContext') : undefined;

                if (extra) {
                    await send(scope.sessionId, extra);
                }
            }
        })().catch(() => undefined);
    }

    /**
     * Before a model step: gives the step's tools their hooks, sends the context of `sessionStart` hooks as a
     * reminder, and asks `userPromptTransformed` hooks about user messages they have not seen.
     */
    public async prepareStep(args: ProcessInputStepArgs): Promise<ProcessInputStepResult | undefined> {
        if (this.empty || this.#lifetime.signal.aborted) {
            return undefined;
        }

        const tools = this.wrapStepTools(args.tools, args.requestContext);
        let mutated = false;
        const scope = this.#scope(args.requestContext);
        const state = scope.sessionId ? this.#options.sessions.get(scope.sessionId) : undefined;

        if (state?.reminder && args.sendSignal) {
            await args.sendSignal({
                type: 'reactive',
                tagName: 'system-reminder',
                contents: state.reminder,
                attributes: { type: REMINDER_TYPE },
                metadata: { systemReminder: { type: REMINDER_TYPE } },
            });
            state.reminder = undefined;
            mutated = true;
        }

        if (scope.sessionId && this.has('userPromptTransformed', scope.agent)) {
            mutated =
                (await this.#transformPrompts(
                    args.messageList.get.all.db(),
                    this.#options.sessions.ensure(scope.sessionId),
                    scope,
                )) || mutated;
        }

        if (tools) {
            return { tools };
        }

        return mutated ? { messageList: args.messageList } : undefined;
    }

    /** Runs the `userPromptTransformed` hooks of the user messages that have not been through them yet. */
    async #transformPrompts(messages: DbMessage[], state: SessionHookState, scope: CallScope): Promise<boolean> {
        let mutated = false;

        for (const message of messages) {
            if (typeof message.id !== 'string' || state.rewrites.has(message.id)) {
                continue;
            }

            const text = userTextOf(message);

            if (text === undefined) {
                continue;
            }

            let rewritten = text;

            for (const hook of this.hooks('userPromptTransformed', scope.agent)) {
                const run = await this.run(hook, scope, { prompt: text, transformedPrompt: rewritten });
                const modified = run.output?.modifiedTransformedPrompt;

                // Anything but a non-empty string leaves the text as it is, rather than blanking it.
                if (run.status === 'ok' && typeof modified === 'string' && modified.trim().length > 0) {
                    rewritten = modified;
                }
            }

            state.rewrites.set(message.id, { from: text, to: rewritten });
            mutated ||= rewritten !== text;
        }

        return mutated;
    }

    /**
     * Right before the model is called: swaps the text of the user messages that `userPromptTransformed` hooks
     * rewrote. Only what the model receives changes; the conversation keeps what the user wrote.
     */
    public rewritePrompt({
        prompt,
        messageList,
        requestContext,
    }: ProcessLLMRequestArgs): ProcessLLMRequestResult | undefined {
        const scope = this.#scope(requestContext);
        const state = scope.sessionId ? this.#options.sessions.get(scope.sessionId) : undefined;

        if (!messageList || !state || state.rewrites.size === 0) {
            return undefined;
        }

        const originals = messageList.get.all
            .db()
            .map((message) =>
                typeof message.id === 'string' ? { id: message.id, text: userTextOf(message) } : undefined,
            )
            .filter((entry): entry is { id: string; text: string } => entry?.text !== undefined);
        let next = 0;
        const messages = prompt.map((message) => {
            if (message.role !== 'user' || !Array.isArray(message.content)) {
                return message;
            }

            const text = message.content
                .filter((part): part is Extract<typeof part, { type: 'text' }> => part.type === 'text')
                .map((part) => part.text)
                .join('');
            // The prompt has no message ids: a message is found by its text, in order, from the last one found.
            const index = originals.findIndex((entry, position) => position >= next && entry.text === text);
            const rewrite = index === -1 ? undefined : state.rewrites.get(originals[index].id);

            if (!rewrite) {
                return message;
            }

            next = index + 1;

            if (rewrite.to === rewrite.from) {
                return message;
            }

            const kept = message.content.filter((part) => part.type !== 'text');

            return { ...message, content: [{ type: 'text' as const, text: rewrite.to }, ...kept] };
        });

        return messages.some((message, index) => message !== prompt[index]) ? { prompt: messages } : undefined;
    }
}

type DbMessage = NonNullable<ProcessInputStepResult['messages']>[number];

/**
 * Input processor that attaches the hooks to the main agent: its tools at every step, the context of its session
 * and the text its model receives.
 */
export class HookToolsProcessor {
    public readonly id = 'htp-hooks';
    public readonly name = 'Harness hooks';

    public constructor(private readonly runtime: HookRuntime) {}

    public async processInputStep(args: ProcessInputStepArgs): Promise<ProcessInputStepResult | undefined> {
        return this.runtime.prepareStep(args);
    }

    public processLLMRequest(args: ProcessLLMRequestArgs): ProcessLLMRequestResult | undefined {
        return this.runtime.rewritePrompt(args);
    }
}
