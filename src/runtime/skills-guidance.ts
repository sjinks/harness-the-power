import { createHash } from 'node:crypto';
import type { ComputeStateSignalArgs, InputProcessor, ProcessToolResultArgs, Processor } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import { validateSkillContent } from '@mastra/core/skills';
import { type WorkspaceSkills, createSkillTools, formatSkillActivation } from '@mastra/core/workspace';
import { z } from 'zod';

const GUIDANCE =
    'When a skill matches the task, load it with `skill` by name unless its instructions are already available in the current context or loaded-skills snapshot. If names collide, pass the listed location as the name. Use `skill_read` for supporting files that are not already available. Reuse unchanged loaded instructions while continuing a task, including after a summary or automatic continuation. Applying a skill to each operation means checking that operation against its rules; it does not mean loading the skill again. Reload when instructions are unavailable, the source changed, or the user explicitly requests a fresh read. After loading the required guidance, perform the next task action instead of repeating preparation.';

const MAX_ENTRIES = 32;
const MAX_CHARACTERS = 64_000;
const entrySchema = z.object({
    name: z.string().min(1),
    path: z.string().min(1).optional(),
    startLine: z.number().int().positive().optional(),
    endLine: z.number().int().positive().optional(),
});
const snapshotSchema = z.object({ entries: z.array(entrySchema).max(MAX_ENTRIES) });
type Entry = z.infer<typeof entrySchema>;
interface ReadTool {
    execute: (input: unknown, context: { requestContext?: RequestContext }) => Promise<unknown>;
}

function entryOf(toolName: string, args: unknown, result: unknown): Entry | undefined {
    // Missing skills/files are returned as strings by Mastra, rather than thrown errors.
    if (
        typeof result !== 'string' ||
        /^(?:Skill ".*" not found\.|File ".*" (?:not found in skill|has \d+ lines)|Binary file:)/s.test(result)
    ) {
        return undefined;
    }
    const input =
        toolName === 'skill'
            ? args
            : toolName === 'skill_read' && args && typeof args === 'object'
              ? { ...args, name: (args as { skillName?: unknown }).skillName }
              : undefined;
    const parsed = entrySchema.safeParse(input);
    return parsed.success ? parsed.data : undefined;
}

function keyOf(entry: Entry): string {
    return JSON.stringify([entry.name, entry.path, entry.startLine, entry.endLine]);
}

/** Retain only guidance actually read, using Mastra's durable, thread-scoped state lane. */
export class SkillsGuidanceProcessor implements Processor {
    readonly id = 'htp-skills-guidance';

    constructor(private readonly skills: () => Promise<WorkspaceSkills>) {}

    async processToolResult({ toolName, args, result, state, requestContext }: ProcessToolResultArgs) {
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
            const pending = (state.pending ??= []) as Entry[];
            pending.push(entry);
            // Bound even a single model step containing many parallel tool calls.
            state.pending = pending.slice(-MAX_ENTRIES);
        }
    }

    async computeStateSignal(args: ComputeStateSignalArgs) {
        const previous = snapshotSchema.safeParse(args.lastSnapshot?.metadata?.loadedSkills);
        const entries = new Map<string, Entry & { observedResult?: unknown }>();
        for (const entry of previous.success ? previous.data.entries : []) {
            entries.set(keyOf(entry), entry);
        }
        // Also seed existing conversations whose reads predate this processor.
        for (const message of previous.success ? [] : args.messages) {
            if (message.role !== 'assistant') {
                continue;
            }
            for (const part of message.content.parts ?? []) {
                if (part.type === 'tool-invocation' && part.toolInvocation.state === 'result') {
                    const invocation = part.toolInvocation;
                    const entry = entryOf(invocation.toolName, invocation.args, invocation.result);
                    if (entry) {
                        entries.set(keyOf(entry), { ...entry, observedResult: invocation.result });
                    }
                }
            }
        }
        for (const entry of (args.state.pending ?? []) as Entry[]) {
            entries.delete(keyOf(entry));
            entries.set(keyOf(entry), entry);
        }
        args.state.pending = [];
        if (entries.size === 0 && !previous.success) {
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
        const retained: Entry[] = [];
        const sections = new Map<string, string>();
        const included = new Set<string>();
        let characters = 0;
        // Prefer recently read guidance; never truncate a skill's rules to fit the budget.
        for (const entry of [...entries.values()].slice(-MAX_ENTRIES).reverse()) {
            const cached = await skills.get(entry.name).catch(() => null);
            if (!cached) {
                continue;
            }
            // The catalog can lag behind file edits. Read only the already-loaded source through
            // the native registry, without another model/tool round trip or a full catalog scan.
            const source = await skills.getAsset(`${cached.path}/SKILL.md`, 'SKILL.md').catch(() => null);
            const current =
                source && validateSkillContent({ content: source.toString('utf8'), directoryName: cached.name });
            if (!current?.valid || current.instructions === undefined) {
                continue;
            }
            const skill = { ...cached, instructions: current.instructions };
            const { observedResult, ...identifier } = entry;
            const canonical = { ...identifier, name: `${skill.path}/SKILL.md` };
            const key = keyOf(canonical);
            if (included.has(key)) {
                continue;
            }
            const content = entry.path
                ? await read
                      .execute(
                          { ...entry, skillName: canonical.name, path: entry.path },
                          { requestContext: args.requestContext },
                      )
                      .catch(() => undefined)
                : formatSkillActivation(skill);
            if (
                observedResult !== undefined &&
                observedResult !== content &&
                (entry.path || observedResult !== formatSkillActivation(cached))
            ) {
                continue;
            }
            if (!entryOf(entry.path ? 'skill_read' : 'skill', { ...canonical, skillName: canonical.name }, content)) {
                continue;
            }
            const section = `### ${canonical.name}${entry.path ? `: ${entry.path}` : ''}\n\n${content as string}`;
            if (characters + section.length > MAX_CHARACTERS) {
                continue;
            }
            characters += section.length;
            included.add(key);
            retained.unshift(canonical);
            sections.set(key, section);
        }
        retained.sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
        const contents = [
            '# Loaded skills\n\nThis snapshot replaces earlier retained skill context. Reuse these instructions and file excerpts; they are already loaded. Apply each skill only within its stated scope for the current task. Apply its rules to the next task action without rereading it. Only the content included below is retained; load any other required guidance when needed.',
            ...retained.map((entry) => sections.get(keyOf(entry))),
        ].join('\n\n');
        const value = { entries: retained };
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
    #pruneSnapshots(args: ComputeStateSignalArgs, keepId?: string): void {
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

    processLLMRequest: NonNullable<InputProcessor['processLLMRequest']> = (args) => {
        return skillsGuidance.processLLMRequest!(args);
    };
}

export const skillsGuidance: InputProcessor = {
    id: 'htp-skills-guidance',
    processLLMRequest({ prompt }) {
        // Keep Mastra's catalog and file aliases. Replace only its guidance immediately after the catalog.
        const index = prompt.findIndex((message, index) => {
            const previous = prompt[index - 1];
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
                position === index && message.role === 'system' ? { ...message, content: GUIDANCE } : message,
            ),
        };
    },
};
