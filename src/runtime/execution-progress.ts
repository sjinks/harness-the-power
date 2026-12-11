import { createHash } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import type {
    ProcessInputStepArgs,
    ProcessLLMRequestArgs,
    ProcessOutputStepArgs,
    ProcessToolResultArgs,
    Processor,
} from '@mastra/core/processors';
import { type CodeOutcome, type CodePageEvidenceIndex, visibleCodeModeEvidence } from './code-mode-output.js';
import { DEFAULT_EXECUTION_SETTINGS, nativeGoalMaxRuns } from '../shared/execution-limits.js';
import { GOAL_RECOVERY_CONTEXT } from './goal-progress.js';
import { scopeOf } from './hook-events.js';
import { FORKED_SUBAGENT } from './subagent-depth.js';
import { CODE_MODE_TOOLS, TOOL } from './tools.js';

export const GOAL_MAX_RUNS = DEFAULT_EXECUTION_SETTINGS.goalMaxRuns;
// User messages renew the guard's budgets within a run. A run-wide cap must not preempt its pause handling.
export const NATIVE_EXECUTION_MAX_STEPS = Number.MAX_SAFE_INTEGER;

export interface ExecutionLimits {
    maxSteps: number;
    maxTokens: number;
    stagnantSteps: number;
    maxGoalRuns: number;
}

const DEFAULT_LIMITS: ExecutionLimits = {
    maxSteps: DEFAULT_EXECUTION_SETTINGS.executionMaxSteps,
    maxTokens: DEFAULT_EXECUTION_SETTINGS.executionMaxTokens,
    stagnantSteps: DEFAULT_EXECUTION_SETTINGS.executionStagnantSteps,
    maxGoalRuns: DEFAULT_EXECUTION_SETTINGS.goalMaxRuns,
};

function resolveLimits(limits: Partial<ExecutionLimits>): ExecutionLimits {
    const result = { ...DEFAULT_LIMITS, ...limits };
    for (const value of Object.values(result)) {
        if (!Number.isSafeInteger(value) || value < 0) {
            throw new Error('Execution limits must be non-negative integers.');
        }
    }
    return result;
}
const MUTATIONS = new Set<string>([
    TOOL.writeFile,
    TOOL.editFile,
    TOOL.astEdit,
    TOOL.applyPatch,
    TOOL.deletePath,
    TOOL.mkdir,
    TOOL.writeExternalFile,
    TOOL.editExternalFile,
]);
const PLANNING = new Set<string>([
    TOOL.writePlan,
    TOOL.taskWrite,
    TOOL.taskUpdate,
    TOOL.taskComplete,
    TOOL.taskCheck,
    TOOL.taskCheckpoint,
]);
interface ReadLine {
    path: string;
    signature: string;
}

interface SurfacedEvidence {
    paths: Set<string>;
    lines: Map<string, Set<string>>;
    fragments: Map<string, ReadFragment[]>;
}

interface ReadFragment {
    signature: string;
    source?: string;
    origin?: string;
    key: string;
}

const nestedReads = new WeakMap<object, (keys: string[], lines: ReadLine[], fragments: ReadFragment[]) => void>();
const pagedReads = new WeakMap<object, (outcome: CodeOutcome, index: CodePageEvidenceIndex) => void>();

/** Called only by the pager after a scoped lookup; post-hook results must still match this proof. */
export function recordCodeModePage(context: unknown, outcome: CodeOutcome, index: CodePageEvidenceIndex): void {
    if (context && typeof context === 'object' && outcome.success && outcome.page) {
        pagedReads.get(context)?.(outcome, index);
    }
}

function rememberEvidence(state: ProgressState, keys: string[], surfaced = false): boolean {
    const reads = surfaced ? state.surfacedReads : state.reads;
    const lines = surfaced ? state.surfaced : state.seen;
    if (surfaced && state.pending) {
        const retained = new Set(state.surfaced);
        const reused = [...new Set(keys)].filter((key) => retained.has(key)).length;
        state.pending.reusedReadUnits = (state.pending.reusedReadUnits ?? 0) + reused;
    }
    // Whole-read digests prevent a replay from churning the finer-grained line cache.
    if (!remember(reads, fingerprint([...new Set(keys)].sort()))) {
        return false;
    }
    let novel = false;
    for (const key of keys) {
        novel = remember(lines, key) || novel;
    }
    return novel;
}

function jsonContainer(text: string): object | undefined {
    const first = text.trimStart()[0];
    if (first !== '{' && first !== '[') {
        return undefined;
    }
    try {
        const value: unknown = JSON.parse(text);
        return value && typeof value === 'object' ? value : undefined;
    } catch {
        return undefined;
    }
}

function matchingFragments(
    value: unknown,
    candidates: SurfacedEvidence,
    source: string | undefined,
    requireSource: boolean,
): ReadFragment[] {
    const matches = (candidates.fragments.get(fingerprint(value)) ?? []).filter(
        (match) => (!requireSource && !source) || !match.source || match.source === source,
    );
    // Generic output cannot identify which query produced it.
    if (requireSource && new Set(matches.map(({ origin, key }) => origin ?? key)).size > 1) {
        return [];
    }
    return matches;
}

function surfacedKeys(
    value: unknown,
    candidates: SurfacedEvidence,
    source?: string,
    partialStrings?: WeakSet<object>,
    requireSource = false,
    partialContainers?: WeakSet<object>,
): string[] {
    if (value && typeof value === 'object' && partialStrings?.has(value)) {
        const text = (value as { text: string }).text;
        const end = text.lastIndexOf('\n');
        if (end < 0) {
            return [];
        }
        // A cut through a longer line may look exactly like an older, shorter
        // source version. Only a delimiter proves that this line is complete.
        value = text.slice(0, end + 1);
    }
    if (value && typeof value === 'object' && 'path' in value && typeof value.path === 'string') {
        source = value.path;
    }
    const parsed = typeof value === 'string' ? jsonContainer(value) : undefined;
    const partial = value && typeof value === 'object' && partialContainers?.has(value);
    if (requireSource && !source && !partial) {
        const structured = parsed ?? (value && typeof value === 'object' ? value : undefined);
        if (structured) {
            const sources = new Set(
                (candidates.fragments.get(fingerprint(structured)) ?? []).map(({ source }) => source),
            );
            // Exact structured content can identify its fetched source, but
            // identical objects from different files remain ambiguous.
            if (sources.size === 1) {
                source = [...sources][0];
            }
        }
    }
    const keys = partial ? [] : matchingFragments(value, candidates, source, requireSource).map(({ key }) => key);
    if (typeof value === 'string') {
        if (parsed) {
            keys.push(...surfacedKeys(parsed, candidates, source, partialStrings, requireSource, partialContainers));
        }
        for (const text of value.split('\n')) {
            const header = [...candidates.paths].find(
                (path) => text.trim() === path || text.trim().startsWith(`${path} (`),
            );
            const fragmentSource = requireSource && header ? header : source;
            const entry = text === value ? undefined : jsonContainer(text);
            if (entry) {
                keys.push(...surfacedKeys(entry, candidates, source, partialStrings, requireSource, partialContainers));
            }
            keys.push(...matchingFragments(text, candidates, fragmentSource, requireSource).map(({ key }) => key));
            if (header) {
                source = header;
            }
            const line = /^(\d+)→(.*)$/.exec(text.trimStart());
            if (!line) {
                continue;
            }
            const signature = fingerprint([Number(line[1]), line[2]]);
            const paths = candidates.lines.get(signature);
            if (paths && (!source || paths.has(source))) {
                // Headerless subsets have no reliable file identity; do not consume named-file evidence.
                keys.push(
                    fingerprint(
                        source ? ['file-line', source, Number(line[1]), line[2]] : ['surfaced-line', null, signature],
                    ),
                );
            }
        }
        return keys;
    }
    if (Array.isArray(value)) {
        return [
            ...keys,
            ...value.flatMap((entry) =>
                surfacedKeys(entry, candidates, source, partialStrings, requireSource, partialContainers),
            ),
        ];
    }
    if (value && typeof value === 'object') {
        return [
            ...keys,
            ...Object.entries(value).flatMap(([key, entry]) =>
                surfacedKeys(
                    entry,
                    candidates,
                    candidates.paths.has(key) ? key : source,
                    partialStrings,
                    requireSource,
                    partialContainers,
                ),
            ),
        ];
    }
    return keys;
}

/** Only fragments present in a supported tool's post-hook result can become surfaced evidence. */
function readFragments(toolName: string, args: unknown, result: unknown): ReadFragment[] {
    if (toolName === TOOL.view || !CODE_MODE_TOOLS.includes(toolName)) {
        return [];
    }
    const origin = fingerprint([toolName, args]);
    const fragments: ReadFragment[] = [];
    const add = (value: unknown, source: string | undefined, location: string[]) => {
        const signature = fingerprint(value);
        fragments.push({
            signature,
            source,
            origin,
            key: fingerprint(['read-fragment', origin, source, location, signature]),
        });
    };
    const visit = (value: unknown, source: string | undefined, location: string[]): void => {
        if (fragments.length >= 16384) {
            return;
        }
        if (typeof value === 'string') {
            for (const line of value.split('\n')) {
                if (line.trim() && fragments.length < 16384) {
                    add(line, source, location);
                }
            }
            const parsed = jsonContainer(value);
            if (parsed) {
                visit(parsed, source, location);
            }
        } else if (Array.isArray(value)) {
            for (const entry of value) {
                visit(entry, source, location);
            }
        } else if (value && typeof value === 'object') {
            if ('path' in value && typeof value.path === 'string') {
                source = value.path;
            }
            add(value, source, location);
            for (const [key, entry] of Object.entries(value)) {
                visit(entry, source, [...location, key]);
            }
        }
        // Bare numbers, flags and nulls do not identify read evidence.
    };
    const path =
        (toolName === TOOL.fileInfo || toolName === TOOL.lspInspect) && args && typeof args === 'object'
            ? (args as { path?: unknown }).path
            : undefined;
    visit(result, typeof path === 'string' ? path : undefined, []);
    return fragments;
}

function readLines(toolName: string, args: unknown, result: unknown): ReadLine[] {
    const path = args && typeof args === 'object' ? (args as { path?: unknown }).path : undefined;
    if (toolName !== TOOL.view || typeof path !== 'string' || typeof result !== 'string') {
        return [];
    }
    return result.split('\n').flatMap((text) => {
        const line = /^(\d+)→(.*)$/.exec(text.trimStart());
        return line ? [{ path, signature: fingerprint([Number(line[1]), line[2]]) }] : [];
    });
}

function evidenceKeys(toolName: string, args: unknown, result: unknown): string[] {
    if (toolName === TOOL.view && typeof result === 'string' && args && typeof args === 'object') {
        const path = (args as { path?: unknown }).path;
        if (typeof path === 'string') {
            const lines = result
                .split('\n')
                .map((line) => /^(\d+)→(.*)$/.exec(line.trimStart()))
                .filter((line) => line !== null);
            if (lines.length > 0) {
                return lines.map((line) => fingerprint(['file-line', path, Number(line[1]), line[2]]));
            }
        }
    }
    return [toolFingerprint(toolName, args, result)];
}

/** Nested Code Mode reads do not pass through Mastra's tool-result processors. Keep only bounded digests. */
export function recordNestedRead(context: unknown, toolName: string, args: unknown, result: unknown): void {
    if (context && typeof context === 'object') {
        nestedReads.get(context)?.(
            evidenceKeys(toolName, args, result),
            readLines(toolName, args, result),
            readFragments(toolName, args, result),
        );
    }
}

interface ProgressState {
    limits: ExecutionLimits;
    goalBudgetInitialized?: boolean;
    seen: string[];
    reads: string[];
    surfaced: string[];
    surfacedReads: string[];
    paths?: string[];
    fragments?: ReadFragment[];
    invalidations: string[];
    stagnant: number;
    steps: number;
    tokens: number;
    userMessage?: string;
    toolEvidence: boolean;
    warning?: string;
    readReuseWarning?: string;
    pending?: {
        calls: number;
        results: number;
        novel: boolean;
        polling: boolean;
        text: string;
        nested?: boolean;
        lines?: ReadLine[];
        fragments?: ReadFragment[];
        pages?: { signature: string; keys: string[] }[];
        reusedReadUnits?: number;
    };
}

function progressState(state: Record<string, unknown>, getLimits: () => ExecutionLimits): ProgressState {
    return (state.progress ??= {
        limits: getLimits(),
        seen: [],
        reads: [],
        surfaced: [],
        surfacedReads: [],
        invalidations: [],
        stagnant: 0,
        steps: 0,
        tokens: 0,
        toolEvidence: false,
    }) as ProgressState;
}

function canonical(value: unknown): string {
    return (
        JSON.stringify(value, (_key, entry: unknown) => {
            if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
                return Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b)));
            }
            return entry;
        }) ?? 'undefined'
    );
}

function fingerprint(value: unknown): string {
    return createHash('sha256').update(canonical(value)).digest('hex');
}

/** Retrieval handles identify stored results, not new evidence. Leave user payload fields intact. */
function codeModeEvidence(result: Record<string, unknown>): Record<string, unknown> {
    const { resultId, ...outcome } = result;
    const page = outcome.page;
    if (typeof resultId !== 'string' || !page || typeof page !== 'object') {
        return outcome;
    }
    const { offset, totalCharacters, text } = page as Record<string, unknown>;
    if (
        typeof offset !== 'number' ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        typeof totalCharacters !== 'number' ||
        !Number.isSafeInteger(totalCharacters) ||
        totalCharacters < offset ||
        typeof text !== 'string' ||
        text.length > totalCharacters - offset
    ) {
        return outcome;
    }
    // Code Mode appends resultId to the original outcome before paging its JSON.
    // Normalize only that final metadata value, even when an offset splits it;
    // replacing arbitrary occurrences would hide genuine changes in user data.
    const encodedId = JSON.stringify(resultId).slice(1, -1);
    const suffix = `,"resultId":"${encodedId}"}`;
    const suffixStart = totalCharacters - suffix.length;
    const overlapStart = Math.max(offset, suffixStart);
    const overlapEnd = Math.min(offset + text.length, totalCharacters);
    if (
        suffixStart < 0 ||
        overlapEnd <= overlapStart ||
        text.slice(overlapStart - offset, overlapEnd - offset) !==
            suffix.slice(overlapStart - suffixStart, overlapEnd - suffixStart)
    ) {
        return outcome;
    }
    const idStart = totalCharacters - encodedId.length - 2;
    const start = Math.max(0, idStart - offset);
    const end = Math.min(text.length, totalCharacters - 2 - offset);
    if (end > start) {
        outcome.page = {
            ...page,
            text: text.slice(0, start) + '0'.repeat(end - start) + text.slice(end),
        };
    }
    return outcome;
}

function toolFingerprint(toolName: string, args: unknown, result: unknown): string {
    if (toolName === TOOL.codeMode) {
        if (args && typeof args === 'object') {
            const { resultId: _resultId, ...inputs } = args as Record<string, unknown>;
            args = inputs;
        }
        if (result && typeof result === 'object') {
            result = codeModeEvidence(result as Record<string, unknown>);
        }
    }
    if (toolName === TOOL.executeCommand) {
        if (args && typeof args === 'object') {
            const { description: _description, ...inputs } = args as Record<string, unknown>;
            args = inputs;
        }
        if (typeof result === 'string') {
            // Node's test reporter adds elapsed times even when the assertions and results are unchanged.
            result = stripVTControlCharacters(result)
                .replace(/^([ \t]*[✔✖].*?)\(\d+(?:\.\d+)?ms\)([ \t]*)$/gm, '$1(elapsed)$2')
                .split('\n')
                .map((line) =>
                    /^(?:[#ℹ] )?duration_ms:? \d+(?:\.\d+)?$/.test(line.trim()) ? 'duration_ms <elapsed>' : line,
                )
                .join('\n');
        }
    }
    return fingerprint([toolName, args, result]);
}

function remember(keys: string[], key: string): boolean {
    if (keys.includes(key)) {
        return false;
    }
    keys.push(key);
    // Retain digests, not command output, and bound memory even on long runs.
    if (keys.length > 4096) {
        keys.shift();
    }
    return true;
}

function successful(result: unknown): boolean {
    if (!result || typeof result !== 'object') {
        return true;
    }
    const value = result as Record<string, unknown>;
    return value.isError !== true && value.success !== false && !value.error;
}

/** Observes evidence, not claimed completion. Repeated calls are allowed; only sustained repetition pauses execution. */
export class ExecutionProgressProcessor implements Processor {
    readonly id = 'htp-execution-progress';
    readonly #getLimits: () => ExecutionLimits;

    constructor(limits: Partial<ExecutionLimits> | (() => Partial<ExecutionLimits>) = {}) {
        if (typeof limits === 'function') {
            this.#getLimits = () => resolveLimits(limits());
        } else {
            const snapshot = resolveLimits(limits);
            this.#getLimits = () => ({ ...snapshot });
        }
    }

    async processInputStep(args: ProcessInputStepArgs) {
        const state = progressState(args.state, this.#getLimits);
        const { limits } = state;
        if (!state.goalBudgetInitialized) {
            state.goalBudgetInitialized = true;
            const { sessionId, agent: subagent } = scopeOf(args.requestContext);
            if (sessionId && args.agent && !subagent && !args.requestContext?.get(FORKED_SUBAGENT)) {
                const goal = await args.agent.getObjective({ threadId: sessionId });
                if (goal?.status === 'active') {
                    const maxRuns = nativeGoalMaxRuns(limits.maxGoalRuns, goal.runsUsed ?? 0);
                    if (goal.maxRuns !== maxRuns) {
                        await args.agent.updateObjectiveOptions({ threadId: sessionId, maxRuns });
                    }
                }
            }
        }
        const user = args.messages.findLast(
            (message) =>
                // Mastra's Observational Memory inserts this prompt-only user-role reminder after compaction.
                message.id !== 'om-continuation' &&
                (message.role === 'user' ||
                    (message.role === 'signal' &&
                        (message.content.metadata?.signal as { type?: string } | undefined)?.type === 'user')),
        );
        if (user) {
            // Hooks and context compaction may rewrite content; only a new message renews the budget.
            const key = fingerprint(user.id);
            if (state.userMessage !== key) {
                state.steps = 0;
                state.tokens = 0;
                state.seen = [];
                state.reads = [];
                state.surfaced = [];
                state.surfacedReads = [];
                state.paths = [];
                state.fragments = [];
                state.invalidations = [];
                state.stagnant = 0;
                state.toolEvidence = false;
                state.pending = undefined;
            }
            state.userMessage = key;
        }
        const previous = state.pending;
        state.readReuseWarning =
            (previous?.reusedReadUnits ?? 0) >= 8
                ? 'Read reuse: recent results included read content already delivered during this user turn, even if the batch also found new evidence. Reuse earlier results when they remain available; request only missing ranges. Reread when context is unavailable, inputs changed, verification needs a fresh check, or the user explicitly requests it. Previously delivered content is not proof that the source is still unchanged.'
                : undefined;
        if (previous) {
            // Unfinished tool calls include approval and background work, not evidence of stagnation.
            if (previous.polling || previous.results < previous.calls) {
                state.stagnant = 0;
            } else if (previous.calls > 0) {
                state.stagnant = previous.novel ? 0 : state.stagnant + 1;
            } else if (previous.text.trim()) {
                const novel = remember(state.seen, fingerprint(['answer', previous.text.trim()]));
                // New wording is not new tool evidence. Preserve repetition across interleaved status reports.
                if (!novel) {
                    state.stagnant += 1;
                } else if (!state.toolEvidence) {
                    state.stagnant = 0;
                }
            }
            state.pending = undefined;
        }
        state.warning = undefined;
        let reason: string | undefined;
        if (limits.maxSteps > 0 && state.steps >= limits.maxSteps) {
            reason = `Execution paused: the ${limits.maxSteps}-step budget was exhausted (${state.steps} observed steps since the latest user message).`;
        } else if (limits.maxTokens > 0 && state.tokens >= limits.maxTokens) {
            reason = `Execution paused: the ${limits.maxTokens}-token budget was exhausted (${state.tokens} reported input/output tokens since the latest user message).`;
        } else if (limits.stagnantSteps > 0 && state.stagnant >= limits.stagnantSteps) {
            reason = `Execution stalled: ${state.stagnant} evidence steps repeated work without new evidence (configured stagnation limit: ${limits.stagnantSteps}).`;
        }
        if (reason) {
            const { sessionId, agent: subagent } = scopeOf(args.requestContext);
            // Forked subagents share the parent's thread but must never pause its objective.
            if (sessionId && args.agent && !subagent && !args.requestContext?.get(FORKED_SUBAGENT)) {
                const goal = await args.agent.getObjective({ threadId: sessionId });
                if (goal?.status === 'active') {
                    await args.agent.updateObjectiveOptions({
                        threadId: sessionId,
                        status: 'paused',
                        pausedReason: reason,
                    });
                }
            }
            args.abort(`${reason} Review the outstanding work before explicitly resuming.`, {
                metadata: { code: 'execution-paused', reason },
            });
        }
        if (limits.stagnantSteps > 0 && state.stagnant > 0) {
            state.warning = [
                `Execution progress warning (${state.stagnant}/${limits.stagnantSteps}).`,
                'Recent steps repeated the same evidence. Reuse established verification results unless relevant inputs changed.',
                'Address the first actionable outstanding requirement or resolve a specific new uncertainty.',
                state.stagnant > 1 && 'Change approach now; do not repeat the same checks or status report.',
                'Do not invent additional delivery prerequisites. If a mandatory requirement is genuinely blocked, identify the missing prerequisite and stop.',
                'This warning does not grant permissions or authorize delivery actions.',
                args.requestContext?.get<typeof GOAL_RECOVERY_CONTEXT, string | undefined>(GOAL_RECOVERY_CONTEXT),
            ]
                .filter(Boolean)
                .join(' ');
        }
        if (args.requestContext) {
            nestedReads.set(args.requestContext, (keys, lines, fragments) => {
                if (state.pending) {
                    state.pending.nested = true;
                    const fetched = rememberEvidence(state, keys);
                    state.pending.novel = fetched || state.pending.novel;
                    state.pending.lines = [...(state.pending.lines ?? []), ...lines].slice(-16384);
                    state.pending.fragments = [...(state.pending.fragments ?? []), ...fragments].slice(-16384);
                    for (const path of new Set(
                        [...lines, ...fragments].flatMap((entry) => {
                            const path = 'path' in entry ? entry.path : entry.source;
                            return path ? [path] : [];
                        }),
                    )) {
                        remember((state.paths ??= []), path);
                    }
                    if (fetched || !state.fragments) {
                        const retained = new Map((state.fragments ?? []).map((entry) => [entry.key, entry]));
                        for (const fragment of fragments) {
                            retained.set(fragment.key, fragment);
                        }
                        state.fragments = [...retained.values()].slice(-4096);
                    }
                }
            });
            pagedReads.set(args.requestContext, (outcome, index) => {
                if (!state.pending || !outcome.page) {
                    return;
                }
                if (!state.paths?.length && !state.fragments?.length) {
                    return;
                }
                const fetched = new Set(state.seen);
                const paths = new Set(state.paths ?? []);
                const page = index.read(outcome.page, paths);
                const keys = page.lines
                    .map(({ path, number, text }) => fingerprint(['file-line', path, number, text]))
                    .filter((key) => fetched.has(key));
                const candidates: SurfacedEvidence = { paths, lines: new Map(), fragments: new Map() };
                for (const fragment of state.fragments ?? []) {
                    const matches = candidates.fragments.get(fragment.signature) ?? [];
                    matches.push(fragment);
                    candidates.fragments.set(fragment.signature, matches);
                }
                keys.push(
                    ...page.fragments.flatMap(({ value, source }) =>
                        surfacedKeys(value, candidates, source, undefined, true),
                    ),
                );
                state.pending.pages = [
                    ...(state.pending.pages ?? []),
                    { signature: fingerprint(outcome), keys: [...new Set(keys)] },
                ].slice(-128);
            });
        }
        state.steps += 1;
        return args.messageList;
    }

    processLLMRequest({ prompt, state }: ProcessLLMRequestArgs) {
        const progress = state.progress as ProgressState | undefined;
        const warning = [progress?.warning, progress?.readReuseWarning].filter(Boolean).join('\n');
        if (warning) {
            // This request-only reminder neither rewrites cached history nor becomes a new user turn.
            return {
                prompt: [
                    ...prompt,
                    {
                        role: 'user' as const,
                        content: [{ type: 'text' as const, text: `<system-reminder>\n${warning}\n</system-reminder>` }],
                    },
                ],
            };
        }
        return undefined;
    }

    processOutputStep(args: ProcessOutputStepArgs) {
        const state = progressState(args.state, this.#getLimits);
        // Mastra reports this step's usage, including repeated/cached input, not a cumulative run total.
        state.tokens += args.usage.totalTokens ?? (args.usage.inputTokens ?? 0) + (args.usage.outputTokens ?? 0);
        state.pending = {
            calls: args.toolCalls?.length ?? 0,
            results: 0,
            novel: false,
            polling: false,
            text: args.text ?? '',
        };
        return args.messageList;
    }

    processToolResult(args: ProcessToolResultArgs) {
        const state = progressState(args.state, this.#getLimits);
        const pending = state.pending;
        if (!pending) {
            return args.messageList;
        }
        pending.results += 1;
        state.toolEvidence = true;
        if (args.toolName === TOOL.getProcessOutput) {
            // Polling is bounded by the execution budgets, not the repetition heuristic.
            pending.polling = true;
        } else if (!PLANNING.has(args.toolName)) {
            const input =
                args.args && typeof args.args === 'object'
                    ? (args.args as { code?: unknown; resultId?: unknown })
                    : undefined;
            const pageRequest =
                args.toolName === TOOL.codeMode && input?.code === undefined && typeof input?.resultId === 'string';
            // nested is shared by the whole model step. A sibling program must
            // not hide the evidence delivered by this independent page request.
            const nestedProgram = args.toolName === TOOL.codeMode && pending.nested && !pageRequest;
            const keys = nestedProgram ? [] : evidenceKeys(args.toolName, args.args, args.result);
            let novel = keys.length > 0 && rememberEvidence(state, keys);
            if (CODE_MODE_TOOLS.includes(args.toolName)) {
                // Native reader results have already crossed their output boundary.
                // Reuse the same identities as the Code Mode projection, including
                // structured/text fragments from readers other than view.
                const delivered =
                    args.toolName === TOOL.view
                        ? keys
                        : readFragments(args.toolName, args.args, args.result).map(({ key }) => key);
                novel = (delivered.length > 0 && rememberEvidence(state, delivered, true)) || novel;
            }
            if (pageRequest) {
                const delivered = pending.pages?.find(({ signature }) => signature === fingerprint(args.result));
                if (delivered?.keys.length) {
                    novel = rememberEvidence(state, delivered.keys, true) || novel;
                }
            }
            if (nestedProgram && args.result && typeof args.result === 'object') {
                const candidates: SurfacedEvidence = { paths: new Set(), lines: new Map(), fragments: new Map() };
                for (const fragment of pending.fragments ?? []) {
                    const matches = candidates.fragments.get(fragment.signature) ?? [];
                    matches.push(fragment);
                    candidates.fragments.set(fragment.signature, matches);
                    if (fragment.source) {
                        candidates.paths.add(fragment.source);
                    }
                }
                for (const { path, signature } of pending.lines ?? []) {
                    candidates.paths.add(path);
                    const paths = candidates.lines.get(signature) ?? new Set<string>();
                    paths.add(path);
                    candidates.lines.set(signature, paths);
                }
                const visible = visibleCodeModeEvidence(args.result);
                const surfaced = visible
                    ? surfacedKeys(
                          visible.value,
                          candidates,
                          undefined,
                          visible.partialStrings,
                          true,
                          visible.partialContainers,
                      )
                    : [];
                novel = (surfaced.length > 0 && rememberEvidence(state, surfaced, true)) || novel;
            }
            pending.novel ||= novel;
            const key = toolFingerprint(args.toolName, args.args, args.result);
            if (
                novel &&
                (MUTATIONS.has(args.toolName) || args.toolName === TOOL.executeCommand) &&
                successful(args.result) &&
                remember(state.invalidations, key)
            ) {
                // Invalidate once per distinct operation, so alternating old commands cannot continually erase evidence.
                state.seen = [key];
                state.reads = [];
                state.surfaced = [];
                state.surfacedReads = [];
                state.paths = [];
                state.fragments = [];
                pending.reusedReadUnits = 0;
            }
        }
        return args.messageList;
    }
}
