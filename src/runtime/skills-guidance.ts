import { createHash } from 'node:crypto';
import type { ComputeStateSignalArgs, InputProcessor, ProcessToolResultArgs, Processor } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import type { MastraCompositeStore } from '@mastra/core/storage';
import { validateSkillContent } from '@mastra/core/skills';
import { type WorkspaceSkills, createSkillTools, formatSkillActivation } from '@mastra/core/workspace';
import { type ObserverMessageTransform, skillResultRedactor } from '@mastra/memory/hooks';
import { z } from 'zod';

const SKILLS_GUIDANCE_ID = 'htp-skills-guidance';
import { LOADED_SKILLS_NOTICE, SKILLS_GUIDANCE } from './prompts/guidance.js';

type StateSignalInput = Omit<ComputeStateSignalArgs, 'activeStateSignals'> & {
    activeStateSignals?: ComputeStateSignalArgs['activeStateSignals'] | null;
};
type StoredMessageContent = Parameters<ObserverMessageTransform>[0]['messages'][number]['content'];

function storedMessageParts(content: Partial<StoredMessageContent>) {
    return content.parts ?? [];
}

function mapStoredParts<T>(parts: T[], project: (part: T, index: number) => T): T[];
function mapStoredParts<T>(parts: T[] | null | undefined, project: (part: T, index: number) => T): T[] | undefined;
function mapStoredParts<T>(parts: T[] | null | undefined, project: (part: T, index: number) => T): T[] | undefined {
    return parts?.map(project);
}

const MAX_ENTRIES = 32;
const MAX_CHARACTERS = 64_000;
const MAX_VERSIONS = 4;
const entrySchema = z.object({
    name: z.string().min(1),
    path: z.string().min(1).optional(),
    startLine: z.number().int().positive().optional(),
    endLine: z.number().int().positive().optional(),
});
const retainedEntrySchema = entrySchema.extend({
    aliases: z.array(z.string().min(1)).max(MAX_ENTRIES).optional(),
    digests: z.array(z.string().length(64)).max(MAX_VERSIONS).optional(),
});
const snapshotSchema = z.object({ entries: z.array(retainedEntrySchema).max(MAX_ENTRIES) });
const skillStateSchema = z.object({
    type: z.literal('state'),
    metadata: z.object({
        state: z.object({ id: z.literal(SKILLS_GUIDANCE_ID), mode: z.literal('snapshot') }),
        loadedSkills: snapshotSchema,
    }),
});
const redactSkillResults = skillResultRedactor({ toolNames: ['skill', 'skill_read'] });

function entryOf(toolName: string, args: unknown, result: unknown): Entry | undefined {
    // Missing skills/files are returned as strings by Mastra, rather than thrown errors.
    if (
        typeof result !== 'string' ||
        /^(?:Skill ".*" not found\.|File ".*" (?:not found in skill|has \d+ lines)|Binary file:)/su.test(result)
    ) {
        return undefined;
    }

    let input;

    if (toolName === 'skill') {
        input = args;
    } else if (toolName === 'skill_read' && args && typeof args === 'object') {
        input = { ...args, name: (args as { skillName?: unknown }).skillName };
    } else {
        input = undefined;
    }

    const parsed = entrySchema.safeParse(input);

    return parsed.success ? parsed.data : undefined;
}

function keyOf(entry: Entry): string {
    return JSON.stringify([entry.name, entry.path, entry.startLine, entry.endLine]);
}

function digestOf(content: string): string {
    return createHash('sha256').update(content).digest('hex');
}

export const skillsGuidance: InputProcessor = {
    id: SKILLS_GUIDANCE_ID,
    processLLMRequest({ prompt }) {
        // Keep Mastra's catalog and file aliases. Replace only its guidance immediately after the catalog.
        const index = prompt.findIndex((message, index) => {
            const previous = index > 0 ? prompt[index - 1] : undefined;

            return (
                previous?.role === 'system' &&
                previous.content.startsWith('# Available Skills\n\n') &&
                message.role === 'system' &&
                message.content.startsWith(
                    'IMPORTANT: Skills are NOT tools. Do not call skill names directly as tool names.',
                )
            );
        });

        if (index < 0) {
            return undefined;
        }

        return {
            prompt: prompt.map((message, position) =>
                position === index && message.role === 'system' ? { ...message, content: SKILLS_GUIDANCE } : message,
            ),
        };
    },
};

/** The worker retains instructions separately; observe task facts rather than duplicate skill text. */
export function projectObservationSkills(input: Parameters<ObserverMessageTransform>[0], selection?: unknown) {
    const selected = snapshotSchema.safeParse(selection);

    if (!selected.success) {
        return { messages: input.messages };
    }

    const identities = new Set(selected.data.entries.map(keyOf));
    const snapshots = input.messages.map((message) =>
        message.role === 'signal' ? skillStateSchema.safeParse(message.content.metadata?.signal) : undefined,
    );
    const proofs = new Map<string, Set<string>>();
    const aliases = new Map<string, Set<string>>();

    for (const entry of [
        ...selected.data.entries,
        ...snapshots.flatMap((snapshot) => (snapshot?.success ? snapshot.data.metadata.loadedSkills.entries : [])),
    ]) {
        const key = keyOf(entry);

        for (const name of [entry.name, ...(entry.aliases ?? [])]) {
            const targets = aliases.get(name) ?? new Set<string>();
            targets.add(entry.name);
            aliases.set(name, targets);
        }

        if (identities.has(key)) {
            const digests = proofs.get(key) ?? new Set<string>();

            for (const digest of entry.digests ?? []) {
                digests.add(digest);
            }

            proofs.set(key, digests);
        }
    }

    const eligible = (invocation: { toolName: string; args?: unknown; result?: unknown; state: string }) => {
        const entry = entryOf(invocation.toolName, invocation.args, invocation.result);
        const targets = entry && aliases.get(entry.name);

        // Resolve the skill name independently of the file/range that supplied
        // the alias evidence, then require proof for the exact selected read.
        if (invocation.state !== 'result' || !entry || targets?.size !== 1) {
            return false;
        }

        const [name] = targets;
        const key = keyOf({ ...entry, name });

        return proofs.get(key)?.has(digestOf(invocation.result as string)) === true;
    };
    const eligiblePart = (part: NonNullable<(typeof input.messages)[number]['content']['parts']>[number]) => {
        if (part.type !== 'tool-invocation') {
            return false;
        }

        const stored = part.providerMetadata?.mastra;
        const payloads = [
            part.toolInvocation.result,
            stored && typeof stored === 'object' ? stored.modelOutput : undefined,
        ].filter((value) => value !== undefined);

        return payloads.length > 0 && payloads.every((result) => eligible({ ...part.toolInvocation, result }));
    };

    return {
        messages: input.messages.flatMap((message, index) => {
            const snapshot = snapshots[index];

            if (
                snapshot?.success &&
                snapshot.data.metadata.loadedSkills.entries.every((entry) => identities.has(keyOf(entry)))
            ) {
                return [];
            }

            if (message.role !== 'assistant') {
                return [message];
            }

            const content: Partial<typeof message.content> = message.content;

            if (!content.parts?.some(eligiblePart) && !content.toolInvocations?.some(eligible)) {
                return [message];
            }

            const projected = redactSkillResults({ ...input, messages: [message] })?.messages[0];

            if (!projected) {
                return [message];
            }

            // The native redactor handles stored modelOutput and legacy copies.
            // Restore unverified reads, errors and refusals even in mixed messages.
            return [
                {
                    ...projected,
                    content: {
                        ...projected.content,
                        parts: mapStoredParts(projected.content.parts, (part, index) => {
                            const original = message.content.parts[index];

                            return eligiblePart(original) ? part : original;
                        }),
                        toolInvocations: projected.content.toolInvocations?.map((invocation, index) =>
                            eligible(message.content.toolInvocations![index])
                                ? invocation
                                : message.content.toolInvocations![index],
                        ),
                    },
                },
            ];
        }),
    };
}

const trackingSchema = z.object({
    mastra: z.object({
        stateSignals: z.object({
            [SKILLS_GUIDANCE_ID]: z.object({
                currentMode: z.literal('snapshot'),
                lastSnapshotSignalId: z.string().min(1),
            }),
        }),
    }),
});

/** Resolve the durable selection, never infer recency from reloaded observation history. */
export function observationSkillsProjection(storage: MastraCompositeStore) {
    return async (input: Parameters<ObserverMessageTransform>[0]) => {
        if (!input.threadId) {
            return { messages: input.messages };
        }

        const store = await storage.getStore('memory');

        if (!store) {
            return { messages: input.messages };
        }

        const thread = await store.getThreadById({ threadId: input.threadId, resourceId: input.resourceId });
        const tracking = trackingSchema.safeParse(thread?.metadata);

        if (!tracking.success) {
            return { messages: input.messages };
        }

        const id = tracking.data.mastra.stateSignals[SKILLS_GUIDANCE_ID].lastSnapshotSignalId;
        const { messages } = await store.listMessagesById({ messageIds: [id] });
        const current = messages.find(
            (message) =>
                message.id === id &&
                message.threadId === input.threadId &&
                (!input.resourceId || message.resourceId === input.resourceId),
        );
        const snapshot =
            current?.role === 'signal' ? skillStateSchema.safeParse(current.content.metadata?.signal) : undefined;
        const latest = trackingSchema.safeParse(
            (await store.getThreadById({ threadId: input.threadId, resourceId: input.resourceId }))?.metadata,
        );

        if (!latest.success || latest.data.mastra.stateSignals[SKILLS_GUIDANCE_ID].lastSnapshotSignalId !== id) {
            return { messages: input.messages };
        }

        return projectObservationSkills(input, snapshot?.success ? snapshot.data.metadata.loadedSkills : undefined);
    };
}

type Entry = z.infer<typeof entrySchema>;
type RetainedEntry = z.infer<typeof retainedEntrySchema>;
interface RetentionProjection {
    contents: string;
    entries: Map<string, RetainedEntry>;
    skills: WorkspaceSkills;
}
interface ReadTool {
    execute: (input: unknown, context: { requestContext?: RequestContext }) => Promise<unknown>;
}

function sectionOf(entry: Entry, content: string): string {
    const range =
        entry.startLine !== undefined || entry.endLine !== undefined
            ? ` (lines ${entry.startLine ?? 'start'}-${entry.endLine ?? 'end'})`
            : '';
    const name = entry.name;
    const path = entry.path ? `: ${entry.path}${range}` : '';

    return `### ${name}${path}\n\n${content}`;
}

function mergeDigests(...digests: string[][]): string[] {
    return [...new Set(digests.flat().reverse())].slice(0, MAX_VERSIONS).reverse();
}

function mergeAliases(...aliases: (string[] | undefined)[]): string[] {
    return [...new Set(aliases.flatMap((names) => names ?? []).reverse())].slice(0, MAX_ENTRIES).reverse();
}

/** Retain only guidance actually read, using Mastra's durable, thread-scoped state lane. */
export class SkillsGuidanceProcessor implements Processor {
    public readonly id = SKILLS_GUIDANCE_ID;

    public constructor(private readonly skills: () => Promise<WorkspaceSkills>) {}

    public async processToolResult({ toolName, args, result, state, requestContext }: ProcessToolResultArgs) {
        const entry = entryOf(toolName, args, result);

        if (entry) {
            const registry = await this.skills();
            const skills = registry.getScoped ? await registry.getScoped({ requestContext }) : registry;
            const skill = await skills.get(entry.name).catch(() => null);

            if (!skill) {
                return;
            }

            const read = createSkillTools(skills).skill_read as ReadTool;
            const expected = entry.path
                ? await read.execute(args, { requestContext }).catch(() => undefined)
                : formatSkillActivation(skill);

            // A hook refusal can also be a plain string. Do not turn a refused read into
            // a successful activation by fetching its instructions on the next step.
            if (result !== expected) {
                return;
            }

            const canonical = { ...entry, name: `${skill.path}/SKILL.md` };

            if (sectionOf(canonical, result as string).length > MAX_CHARACTERS) {
                return;
            }

            state.pending ??= [];
            const pending = state.pending as RetainedEntry[];
            const prior = pending.find((item) => keyOf(item) === keyOf(canonical));
            const retained = {
                ...canonical,
                aliases: mergeAliases(prior?.aliases, [entry.name]).filter((name) => name !== canonical.name),
                digests: mergeDigests(prior?.digests ?? [], [digestOf(result as string)]),
            };

            // Resolve aliases before applying the bounded pending-entry budget, so aliases cannot displace other skills.
            state.pending = [...pending.filter((item) => keyOf(item) !== keyOf(canonical)), retained].slice(
                -MAX_ENTRIES,
            );
        }
    }

    public async computeStateSignal(args: StateSignalInput) {
        const priorProjection = args.state.retentionProjection as RetentionProjection | undefined;
        delete args.state.retentionProjection;
        const previous = snapshotSchema.safeParse(args.lastSnapshot?.metadata?.loadedSkills);
        const entries = new Map<string, RetainedEntry & { observedResult?: unknown }>();

        for (const entry of previous.success ? previous.data.entries : []) {
            entries.set(keyOf(entry), entry);
        }

        // Also seed existing conversations whose reads predate this processor.
        // Keep candidates until validation so a later refused read cannot hide an earlier successful read.
        const historical: (RetainedEntry & { observedResult?: unknown })[] = [];

        for (const message of previous.success ? [] : args.messages) {
            if (message.role !== 'assistant') {
                continue;
            }

            for (const part of storedMessageParts(message.content)) {
                if (part.type === 'tool-invocation' && part.toolInvocation.state === 'result') {
                    const invocation = part.toolInvocation;
                    const entry = entryOf(invocation.toolName, invocation.args, invocation.result);

                    if (entry) {
                        historical.push({ ...entry, observedResult: invocation.result });
                    }
                }
            }
        }

        for (const entry of (args.state.pending ?? []) as RetainedEntry[]) {
            const prior = entries.get(keyOf(entry));
            entries.delete(keyOf(entry));
            entries.set(keyOf(entry), {
                ...entry,
                aliases: mergeAliases(prior?.aliases, entry.aliases),
                digests: mergeDigests(prior?.digests ?? [], entry.digests ?? []),
            });
        }

        args.state.pending = [];

        if (entries.size === 0 && historical.length === 0 && !previous.success) {
            return undefined;
        }

        const registry = await this.skills();
        const skills = registry.getScoped
            ? await registry.getScoped({ requestContext: args.requestContext })
            : registry;

        if (args.stepNumber === 0) {
            await skills.maybeRefresh({ requestContext: args.requestContext });
        }

        const read = createSkillTools(skills).skill_read as ReadTool;
        // A historical refusal is still a candidate: it must be compared with the
        // expected result, not allowed to suppress an earlier successful read.
        // Cache native lookups/reads (including misses) only for this compute so
        // repeated refusals do not multiply I/O and later computes see edits.
        const resolved = new Map<string, Awaited<ReturnType<WorkspaceSkills['get']>>>();
        const sources = new Map<string, { currentActivation: string; cachedActivation: string } | null>();
        const expectedReferences = new Map<string, string | undefined>();
        const validated: { entry: RetainedEntry; section: string }[] = [];
        const validatedKeys = new Set<string>();

        // Validate before selection so a recently read reference can reserve its
        // already-loaded main instructions even when the main was read much earlier.
        for (const entry of [...historical, ...entries.values()].reverse()) {
            let cached = resolved.get(entry.name);

            if (cached === undefined) {
                cached = await skills.get(entry.name).catch(() => null);
                resolved.set(entry.name, cached);
            }

            if (!cached) {
                continue;
            }

            const { observedResult, digests, aliases, ...identifier } = entry;
            const canonical = { ...identifier, name: `${cached.path}/SKILL.md` };
            const key = keyOf(canonical);

            if (validatedKeys.has(key)) {
                continue;
            }

            // The catalog can lag behind file edits. Read only the already-loaded source through
            // the native registry, without another model/tool round trip or a full catalog scan.
            let source = sources.get(canonical.name);

            if (source === undefined) {
                const bytes = await skills.getAsset(canonical.name, 'SKILL.md').catch(() => null);
                const current =
                    bytes && validateSkillContent({ content: bytes.toString('utf8'), directoryName: cached.name });

                source =
                    current?.valid && current.instructions !== undefined
                        ? {
                              currentActivation: formatSkillActivation({
                                  ...cached,
                                  instructions: current.instructions,
                              }),
                              cachedActivation: formatSkillActivation(cached),
                          }
                        : null;
                sources.set(canonical.name, source);
            }

            if (!source) {
                continue;
            }

            let content: unknown = source.currentActivation;

            if (entry.path) {
                if (!expectedReferences.has(key)) {
                    const result = await read
                        .execute(
                            { ...identifier, skillName: canonical.name, path: entry.path },
                            { requestContext: args.requestContext },
                        )
                        .catch(() => undefined);

                    // Media and other non-text results are not retained guidance.
                    expectedReferences.set(key, typeof result === 'string' ? result : undefined);
                }

                content = expectedReferences.get(key);
            }

            if (
                observedResult !== undefined &&
                observedResult !== content &&
                (entry.path || observedResult !== source.cachedActivation)
            ) {
                continue;
            }

            if (!entryOf(entry.path ? 'skill_read' : 'skill', { ...canonical, skillName: canonical.name }, content)) {
                continue;
            }

            const section = sectionOf(canonical, content as string);

            if (section.length > MAX_CHARACTERS) {
                continue;
            }

            validatedKeys.add(key);
            validated.push({
                entry: {
                    ...canonical,
                    aliases: mergeAliases(aliases, observedResult !== undefined ? [entry.name] : []).filter(
                        (name) => name !== canonical.name,
                    ),
                    digests: mergeDigests(
                        digests ?? [],
                        typeof observedResult === 'string' ? [digestOf(observedResult)] : [],
                        [digestOf(content as string)],
                    ),
                },
                section,
            });
        }

        const mains = new Map(
            validated.filter(({ entry }) => !entry.path).map((candidate) => [candidate.entry.name, candidate]),
        );
        const retained: RetainedEntry[] = [];
        const sections = new Map<string, string>();
        const included = new Set<string>();
        let characters = 0;

        // Keep a reference usable with its known main. A reference loaded on its
        // own remains independent: never activate a main that was not validated.
        for (const candidate of validated) {
            const { entry } = candidate;

            if (included.has(keyOf(entry))) {
                continue;
            }

            const main = entry.path ? mains.get(entry.name) : undefined;
            const group = main && !included.has(keyOf(main.entry)) ? [main, candidate] : [candidate];
            const requiredCharacters = group.reduce((sum, item) => sum + item.section.length, 0);

            if (retained.length + group.length > MAX_ENTRIES || characters + requiredCharacters > MAX_CHARACTERS) {
                continue;
            }

            characters += requiredCharacters;
            retained.unshift(...group.map((item) => item.entry));

            for (const item of group) {
                const key = keyOf(item.entry);
                included.add(key);
                sections.set(key, item.section);
            }
        }

        const ordered = [...retained].sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
        const contents = [LOADED_SKILLS_NOTICE, ...ordered.map((entry) => sections.get(keyOf(entry)))].join('\n\n');
        const projectionEntries = new Map(retained.map((entry) => [keyOf(entry), entry]));
        // Keep durable metadata bounded. Older, already-verified versions can still
        // be compacted when their proof is available in this request or a native
        // snapshot in active history. Only carry those extra fingerprints while
        // their original result is still in the live window.
        let visibleDigests: Set<string> | undefined;
        const includeProofs = (entry: RetainedEntry) => {
            const key = keyOf(entry);
            const selected = projectionEntries.get(key);
            const additional = entry.digests?.filter((digest) => !selected?.digests?.includes(digest));

            if (!selected || !additional?.length) {
                return;
            }

            if (!visibleDigests) {
                visibleDigests = new Set();

                for (const message of args.messages) {
                    if (message.role !== 'assistant') {
                        continue;
                    }

                    for (const part of storedMessageParts(message.content)) {
                        if (part.type === 'tool-invocation' && part.toolInvocation.state === 'result') {
                            const invocation = part.toolInvocation;

                            if (entryOf(invocation.toolName, invocation.args, invocation.result)) {
                                visibleDigests.add(digestOf(invocation.result as string));
                            }
                        }
                    }
                }
            }

            const visible = visibleDigests;
            projectionEntries.set(key, {
                ...selected,
                digests: [...(selected.digests ?? []), ...additional.filter((digest) => visible.has(digest))],
            });
        };

        for (const entry of priorProjection?.entries.values() ?? []) {
            includeProofs(entry);
        }

        for (const signal of args.activeStateSignals ?? []) {
            const state = signal.metadata?.state;

            if (state?.id !== this.id || state.threadId !== args.threadId || state.mode !== 'snapshot') {
                continue;
            }

            const historicalSnapshot = snapshotSchema.safeParse(signal.metadata?.loadedSkills);

            for (const entry of historicalSnapshot.success ? historicalSnapshot.data.entries : []) {
                includeProofs(entry);
            }
        }

        args.state.retentionProjection = {
            contents,
            entries: projectionEntries,
            skills,
        } satisfies RetentionProjection;
        const value = { entries: retained };
        // Recency is durable selection state. Mastra skips *all* persistence for an
        // unchanged cache key, including metadata, so a changed selection order
        // must produce a new snapshot even when the sorted rendered body is identical.
        // Rereading the most recent entry leaves both metadata and body unchanged.
        const cacheKey = createHash('sha256')
            .update(JSON.stringify([value, contents]))
            .digest('hex');

        if (args.contextWindow.hasSnapshot && args.tracking?.currentCacheKey === cacheKey) {
            if (args.lastSnapshot) {
                this.#pruneSnapshots(args, args.lastSnapshot.id);
            }

            return undefined;
        }

        this.#pruneSnapshots(args);

        return { mode: 'snapshot' as const, cacheKey, contents, metadata: { loadedSkills: value } };
    }

    /** Keep the complete replacement in the live window without deleting the stored audit trail. */
    #pruneSnapshots(args: StateSignalInput, keepId?: string): void {
        const superseded = (args.activeStateSignals ?? [])
            .filter((signal) => {
                const state = signal.metadata?.state;

                return (
                    signal.id !== keepId &&
                    state?.id === this.id &&
                    state.threadId === args.threadId &&
                    state.mode === 'snapshot'
                );
            })
            .map((signal) => signal.id);

        if (superseded.length) {
            args.messageList.removeByIds(superseded, { pruned: true });
        }
    }

    public processLLMRequest: NonNullable<InputProcessor['processLLMRequest']> = async (args) => {
        const guidance = await skillsGuidance.processLLMRequest!(args);
        const prompt = guidance?.prompt ?? args.prompt;
        // Some callers do not provide per-run processor state.
        const request: Partial<typeof args> = args;
        const retention = request.state?.retentionProjection as RetentionProjection | undefined;

        if (!retention?.entries.size) {
            return guidance;
        }

        // The installed Mastra version renders the native state signal as a user text part.
        // Only compact results if the complete replacement is actually present in this request.
        const snapshot = `<state>${retention.contents.replace(/<\/[sS][tT][aA][tT][eE]\s*>/gu, (tag) => tag.replaceAll('<', '&lt;').replaceAll('>', '&gt;'))}</state>`;

        if (
            !prompt.some(
                (message) =>
                    message.role === 'user' &&
                    message.content.some((part) => part.type === 'text' && part.text === snapshot),
            )
        ) {
            return guidance;
        }

        const calls = new Map<string, { toolName: string; input: unknown }>();

        for (const message of prompt) {
            if (message.role === 'assistant') {
                for (const part of message.content) {
                    if (part.type === 'tool-call') {
                        calls.set(part.toolCallId, part);
                    }
                }
            }
        }

        const identities = new Map<string, Promise<string | undefined>>();
        const compacted = await Promise.all(
            prompt.map(async (message) => {
                if (message.role !== 'tool') {
                    return { message, changed: false };
                }

                const content = await Promise.all(
                    message.content.map(async (part) => {
                        // Preserve unfamiliar provider parts even when the SDK type only lists tool results here.
                        const toolPart: { type: string } = part;

                        if (toolPart.type !== 'tool-result' || part.output.type !== 'text') {
                            return part;
                        }

                        const call = calls.get(part.toolCallId);
                        const entry =
                            call?.toolName === part.toolName
                                ? entryOf(part.toolName, call.input, part.output.value)
                                : undefined;

                        if (!entry) {
                            return part;
                        }

                        let identity = identities.get(entry.name);

                        if (!identity) {
                            identity = retention.skills
                                .get(entry.name)
                                .catch(() => null)
                                .then((skill) => (skill ? `${skill.path}/SKILL.md` : undefined));
                            identities.set(entry.name, identity);
                        }

                        const name = await identity;
                        const retained = name && retention.entries.get(keyOf({ ...entry, name }));

                        if (!retained || !retained.digests?.includes(digestOf(part.output.value))) {
                            return part;
                        }

                        return { ...part, output: { type: 'text' as const, value: 'See loaded-skills snapshot.' } };
                    }),
                );

                return {
                    message: { ...message, content },
                    changed: content.some((part, index) => part !== message.content[index]),
                };
            }),
        );

        return compacted.some((entry) => entry.changed)
            ? { prompt: compacted.map((entry) => entry.message) }
            : guidance;
    };
}
