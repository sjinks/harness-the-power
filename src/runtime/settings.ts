import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { DEFAULT_TERMINAL_SETTINGS, terminalSettingsSchema } from '../shared/terminal-settings.js';
import {
    DEFAULT_CODEX_KEEP_USER_TOKENS,
    DEFAULT_COMPACTION_CONTEXT_TOKENS,
    DEFAULT_COMPACTION_THRESHOLD_PERCENT,
    DEFAULT_PI_KEEP_RECENT_TOKENS,
    DEFAULT_PI_RESERVE_TOKENS,
    MAX_COMPACTION_CONTEXT_TOKENS,
    MIN_COMPACTION_CONTEXT_TOKENS,
} from '../shared/compaction.js';
import {
    type AppSettings,
    DEFAULT_GIT_CO_AUTHOR,
    DEFAULT_TRACE_RETENTION_DAYS,
    type ExternalFolderGrant,
    MAX_TRACE_RETENTION_DAYS,
} from '../shared/protocol.js';
import { DEFAULT_EXECUTION_SETTINGS, EXECUTION_SETTING_RANGES } from '../shared/execution-limits.js';
import { RouteError } from './util.js';
import { ROUTER_CLASSIFIER_MODELS } from '../shared/model-router.js';
import { SYSTEM_PROMPT_SECTIONS, type SystemPromptSection } from '../shared/system-prompt.js';
import { dockerSandboxSettingsSchema } from './docker-sandboxes.js';

const classifierModelId = z
    .string()
    .refine((id) => ROUTER_CLASSIFIER_MODELS.some((model) => model.id === id))
    .nullable();

const contextTokens = z.number().int().min(MIN_COMPACTION_CONTEXT_TOKENS).max(MAX_COMPACTION_CONTEXT_TOKENS);
const thresholdPercent = z.number().int().min(1).max(100);
const traceRetentionDays = z.number().int().min(1).max(MAX_TRACE_RETENTION_DAYS);
const systemPrompt = z
    .string()
    .nullable()
    .transform((value) => (value?.trim() ? value : null));
const promptSection = z.enum(Object.keys(SYSTEM_PROMPT_SECTIONS) as SystemPromptSection[]);
const promptOptions = z.object({
    disabledSystemPromptSections: z
        .array(promptSection)
        .transform((sections) => [...new Set(sections)])
        .optional(),
    systemPromptSectionText: z
        .partialRecord(
            promptSection,
            z.string().refine((text) => Boolean(text.trim())),
        )
        .optional(),
    personalityId: z
        .string()
        .regex(/^[a-f0-9]{64}$/u)
        .nullable()
        .optional(),
});
const gitCoAuthor = z
    .string()
    .trim()
    .max(256)
    .regex(/^(?:[^<>`\p{Cc}\p{Zl}\p{Zp}]+ <[^<>`@\s]+@[^<>`@\s]+>)?$/u);
const modelId = z
    .string()
    .trim()
    .min(1)
    .regex(/^[^/\s]+\/[^/\s]\S*$/u)
    .nullable();
const positiveCompactionTokens = z.number().int().positive().max(MAX_COMPACTION_CONTEXT_TOKENS).nullable();
const compactionTokenLimit = z.number().int().min(0).max(MAX_COMPACTION_CONTEXT_TOKENS);
const compactionStrategy = z.enum(['observational', 'pi', 'codex']);
const compactionObserveAttachments = z.union([z.literal('sdk-default'), z.literal('auto'), z.boolean()]);
const compactionPatch = z
    .object({
        compactionContextTokens: contextTokens,
        workingContextTokens: contextTokens.nullable(),
        compactionThresholdPercent: thresholdPercent,
        compactionModelId: modelId,
        compactionStrategy,
        compactionReflectorModelId: modelId,
        compactionMessageTokens: positiveCompactionTokens,
        compactionObservationTokens: positiveCompactionTokens,
        compactionCaveman: z.boolean(),
        compactionObserveAttachments,
        compactionReserveTokens: compactionTokenLimit,
        compactionKeepRecentTokens: compactionTokenLimit,
        compactionCodexMaxTokens: positiveCompactionTokens,
        compactionCodexKeepUserTokens: compactionTokenLimit,
    })
    .partial();

const executionLimit = (key: keyof typeof EXECUTION_SETTING_RANGES) => {
    const { min, max } = EXECUTION_SETTING_RANGES[key];

    return z.number().int().min(min).max(max);
};
const executionPatch = z.object({
    executionMaxSteps: executionLimit('executionMaxSteps').optional(),
    executionMaxTokens: executionLimit('executionMaxTokens').optional(),
    executionStagnantSteps: executionLimit('executionStagnantSteps').optional(),
    goalMaxRuns: executionLimit('goalMaxRuns').optional(),
});

const DEFAULTS: AppSettings = {
    ...DEFAULT_TERMINAL_SETTINGS,
    ...DEFAULT_EXECUTION_SETTINGS,
    recentWorkspaces: [],
    trustedWorkspaces: [],
    permissionPreset: 'manual',
    gitCoAuthor: DEFAULT_GIT_CO_AUTHOR,
    systemPrompt: null,
    compactionContextTokens: DEFAULT_COMPACTION_CONTEXT_TOKENS,
    workingContextTokens: null,
    compactionThresholdPercent: DEFAULT_COMPACTION_THRESHOLD_PERCENT,
    compactionStrategy: 'observational',
    compactionReflectorModelId: null,
    compactionMessageTokens: null,
    compactionObservationTokens: null,
    compactionCaveman: false,
    compactionObserveAttachments: 'sdk-default',
    compactionReserveTokens: DEFAULT_PI_RESERVE_TOKENS,
    compactionKeepRecentTokens: DEFAULT_PI_KEEP_RECENT_TOKENS,
    compactionCodexMaxTokens: null,
    compactionCodexKeepUserTokens: DEFAULT_CODEX_KEEP_USER_TOKENS,
    codeMode: false,
    conversationTracing: false,
    traceRetentionDays: DEFAULT_TRACE_RETENTION_DAYS,
};

const MAX_RECENT = 20;
const disabledCustomizations = z.array(z.string().min(1));
const folderPath = z.string().trim().min(1);
const externalFolderGrants = z.array(
    z.object({
        workspacePath: folderPath,
        path: folderPath,
        access: z.enum(['read', 'write']),
    }),
);

function canonicalFolder(path: string): string {
    const absolute = path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;

    if (isAbsolute(absolute)) {
        try {
            const canonical = realpathSync.native(absolute);

            if (statSync(canonical).isDirectory()) {
                return canonical;
            }
        } catch {
            // Report invalid and inaccessible paths together.
        }
    }

    throw new RouteError('Enter the absolute path of an existing folder.', 400);
}

function containsFolder(root: string, path: string): boolean {
    const child = relative(root, path);

    return !isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`);
}

function normalizeFolderGrants(value: unknown, existing: readonly ExternalFolderGrant[]): ExternalFolderGrant[] {
    const parsed = externalFolderGrants.safeParse(value);

    if (!parsed.success) {
        throw new RouteError('Invalid external folder grants.', 400);
    }

    const grants: ExternalFolderGrant[] = [];

    for (const grant of parsed.data) {
        const previous = existing.find(
            (item) =>
                item.workspacePath === grant.workspacePath && item.path === grant.path && item.access === grant.access,
        );
        const normalized = previous ?? {
            workspacePath: canonicalFolder(grant.workspacePath),
            path: canonicalFolder(grant.path),
            access: grant.access,
        };

        if (containsFolder(normalized.workspacePath, normalized.path)) {
            throw new RouteError('The workspace already contains that folder.', 400);
        }

        if (
            grants.some(
                (item) =>
                    item.workspacePath === normalized.workspacePath &&
                    (containsFolder(item.path, normalized.path) || containsFolder(normalized.path, item.path)),
            )
        ) {
            throw new RouteError('External folder grants for a workspace cannot overlap.', 400);
        }

        grants.push(normalized);
    }

    return grants;
}

type StoredSettings = AppSettings & { approvedTemporaryDirectory?: string };

/** Application preferences in the data directory. Sessions live in Mastra storage. */
export class SettingsStore {
    readonly #file: string;
    readonly #temporaryDirectoryPath: string;
    #approvedTemporaryDirectory: string | undefined;
    #value: AppSettings;
    readonly #listeners = new Set<(settings: AppSettings) => void>();

    public constructor(file: string, temporaryDirectoryPath = tmpdir()) {
        this.#file = file;
        this.#temporaryDirectoryPath = temporaryDirectoryPath;
        const { approvedTemporaryDirectory, ...saved } = this.#read();

        if (typeof approvedTemporaryDirectory === 'string' && isAbsolute(approvedTemporaryDirectory)) {
            this.#approvedTemporaryDirectory = approvedTemporaryDirectory;
        }

        this.#value = this.#withTemporaryDirectoryStatus({
            ...DEFAULTS,
            ...saved,
            allowExternalHostFilesByDefault:
                saved.permissionPreset === 'allow-all' && saved.allowExternalHostFilesByDefault === true,
            ...Object.fromEntries(
                Object.entries(terminalSettingsSchema.shape).map(([key, schema]) => [
                    key,
                    schema.safeParse(saved[key as keyof AppSettings]).data ??
                        DEFAULT_TERMINAL_SETTINGS[key as keyof typeof DEFAULT_TERMINAL_SETTINGS],
                ]),
            ),
            executionMaxSteps: executionLimit('executionMaxSteps')
                .catch(DEFAULTS.executionMaxSteps)
                .parse(saved.executionMaxSteps),
            executionMaxTokens: executionLimit('executionMaxTokens')
                .catch(DEFAULTS.executionMaxTokens)
                .parse(saved.executionMaxTokens),
            executionStagnantSteps: executionLimit('executionStagnantSteps')
                .catch(DEFAULTS.executionStagnantSteps)
                .parse(saved.executionStagnantSteps),
            goalMaxRuns: executionLimit('goalMaxRuns').catch(DEFAULTS.goalMaxRuns).parse(saved.goalMaxRuns),
            gitCoAuthor: gitCoAuthor.catch(DEFAULT_GIT_CO_AUTHOR).parse(saved.gitCoAuthor),
            systemPrompt: systemPrompt.catch(null).parse(saved.systemPrompt),
            disabledSystemPromptSections: promptOptions.shape.disabledSystemPromptSections
                .catch([])
                .parse(saved.disabledSystemPromptSections),
            personalityId: promptOptions.shape.personalityId.catch(null).parse(saved.personalityId),
            systemPromptSectionText: promptOptions.shape.systemPromptSectionText
                .catch({})
                .parse(saved.systemPromptSectionText),
            compactionContextTokens: contextTokens
                .catch(DEFAULTS.compactionContextTokens)
                .parse(saved.compactionContextTokens),
            workingContextTokens: contextTokens.nullable().catch(null).parse(saved.workingContextTokens),
            compactionThresholdPercent: thresholdPercent
                .catch(DEFAULTS.compactionThresholdPercent)
                .parse(saved.compactionThresholdPercent),
            compactionModelId: modelId.optional().catch(undefined).parse(saved.compactionModelId),
            compactionStrategy: compactionStrategy.catch('observational').parse(saved.compactionStrategy),
            compactionReflectorModelId: modelId.catch(null).parse(saved.compactionReflectorModelId),
            compactionMessageTokens: positiveCompactionTokens.catch(null).parse(saved.compactionMessageTokens),
            compactionObservationTokens: positiveCompactionTokens.catch(null).parse(saved.compactionObservationTokens),
            compactionCaveman: z.boolean().catch(false).parse(saved.compactionCaveman),
            compactionObserveAttachments: compactionObserveAttachments
                .catch('sdk-default')
                .parse(saved.compactionObserveAttachments),
            compactionReserveTokens: compactionTokenLimit
                .catch(DEFAULT_PI_RESERVE_TOKENS)
                .parse(saved.compactionReserveTokens),
            compactionKeepRecentTokens: compactionTokenLimit
                .catch(DEFAULT_PI_KEEP_RECENT_TOKENS)
                .parse(saved.compactionKeepRecentTokens),
            compactionCodexMaxTokens: positiveCompactionTokens.catch(null).parse(saved.compactionCodexMaxTokens),
            compactionCodexKeepUserTokens: compactionTokenLimit
                .catch(DEFAULT_CODEX_KEEP_USER_TOKENS)
                .parse(saved.compactionCodexKeepUserTokens),
            classifierModelId: classifierModelId.optional().catch(undefined).parse(saved.classifierModelId),
            titleModelId: modelId.optional().catch(undefined).parse(saved.titleModelId),
            agentRouterClassifierModelId: classifierModelId
                .optional()
                .catch(undefined)
                .parse(saved.agentRouterClassifierModelId),
            codeMode: z.boolean().catch(false).parse(saved.codeMode),
            conversationTracing: z.boolean().catch(false).parse(saved.conversationTracing),
            traceRetentionDays: traceRetentionDays.catch(DEFAULT_TRACE_RETENTION_DAYS).parse(saved.traceRetentionDays),
            disabledCustomizations: disabledCustomizations.catch([]).parse(saved.disabledCustomizations),
            allowTemporaryDirectoryAccess: saved.allowTemporaryDirectoryAccess === true,
            dockerSandboxes: dockerSandboxSettingsSchema.optional().parse(saved.dockerSandboxes),
            externalFolderGrants: externalFolderGrants
                .catch([])
                .parse(saved.externalFolderGrants)
                .filter(({ path, workspacePath }) => isAbsolute(path) && isAbsolute(workspacePath)),
        });
    }

    #read(): Partial<StoredSettings> {
        if (!existsSync(this.#file)) {
            return {};
        }

        try {
            const saved: unknown = JSON.parse(readFileSync(this.#file, 'utf8'));

            return typeof saved === 'object' && saved !== null && !Array.isArray(saved) ? saved : {};
        } catch {
            return {};
        }
    }

    public get(): AppSettings {
        return this.#value;
    }

    public dockerSandboxFor(workspacePath: string | undefined) {
        const settings = this.#value.dockerSandboxes;
        const assignment = settings?.assignments.find((entry) => entry.workspacePath === workspacePath);

        return assignment && settings?.profiles.find(({ id }) => id === assignment.profileId);
    }

    #withTemporaryDirectoryStatus(settings: AppSettings): AppSettings {
        return Object.defineProperties(settings, {
            temporaryDirectoryAvailable: {
                enumerable: true,
                get: () => this.#temporaryDirectory(settings.allowTemporaryDirectoryAccess === true) !== undefined,
            },
            temporaryDirectoryPath: {
                enumerable: true,
                get: () => this.#temporaryDirectory(false),
            },
        });
    }

    #temporaryDirectory(requireApproval: boolean): string | undefined {
        try {
            const path = canonicalFolder(this.#temporaryDirectoryPath);

            if (dirname(path) !== path && (!requireApproval || path === this.#approvedTemporaryDirectory)) {
                return path;
            }
        } catch {
            // Availability is reported separately from the saved preference.
        }

        return undefined;
    }

    public externalFoldersFor(
        workspacePath: string | undefined,
        includeTemporaryDirectory = true,
    ): ExternalFolderGrant[] {
        if (!workspacePath) {
            return [];
        }

        const temp =
            includeTemporaryDirectory && this.#value.allowTemporaryDirectoryAccess
                ? this.#temporaryDirectory(true)
                : undefined;
        const grants = (this.#value.externalFolderGrants ?? []).filter(
            (grant) => grant.workspacePath === workspacePath && (!temp || !containsFolder(temp, grant.path)),
        );

        if (temp) {
            grants.push({ workspacePath, path: temp, access: 'write' });
        }

        return grants;
    }

    public update(patch: Partial<AppSettings>, expectedTemporaryDirectory?: string): AppSettings {
        const requestedPreset: unknown = patch.permissionPreset;

        if (requestedPreset !== undefined && requestedPreset !== 'manual' && requestedPreset !== 'allow-all') {
            throw new RouteError('Choose a valid permission preset.', 400);
        }

        if (
            patch.allowExternalHostFilesByDefault !== undefined &&
            (typeof patch.allowExternalHostFilesByDefault !== 'boolean' ||
                (patch.allowExternalHostFilesByDefault && patch.permissionPreset !== 'allow-all'))
        ) {
            throw new RouteError('External host file approval requires an explicit Allow All preset.', 400);
        }

        if (
            patch.allowTemporaryDirectoryAccess !== undefined &&
            typeof patch.allowTemporaryDirectoryAccess !== 'boolean'
        ) {
            throw new RouteError('Temporary directory access must be true or false.', 400);
        }

        let approvedTemporaryDirectory = this.#approvedTemporaryDirectory;

        if (patch.allowTemporaryDirectoryAccess === true) {
            approvedTemporaryDirectory = this.#temporaryDirectory(this.#value.allowTemporaryDirectoryAccess === true);

            if (!approvedTemporaryDirectory) {
                throw new RouteError('The system temporary directory is unavailable or needs renewed approval.', 400);
            }

            if (approvedTemporaryDirectory !== expectedTemporaryDirectory) {
                throw new RouteError(
                    'The system temporary directory has changed. Review its path before enabling access.',
                    409,
                );
            }
        } else if (patch.allowTemporaryDirectoryAccess === false) {
            approvedTemporaryDirectory = undefined;
        }

        const terminal = terminalSettingsSchema.partial().safeParse(patch);

        if (!terminal.success) {
            throw new RouteError('Invalid terminal settings. Choose a shell executable and boolean options.', 400);
        }

        const classifier = classifierModelId.optional().safeParse(patch.classifierModelId);
        const titleModel = modelId.optional().safeParse(patch.titleModelId);

        if (!titleModel.success) {
            throw new RouteError('Choose a valid model ID for conversation titles.', 400);
        }

        if (!classifier.success) {
            throw new RouteError('Choose a supported decision model from the classifier settings.', 400);
        }

        if (!classifierModelId.optional().safeParse(patch.agentRouterClassifierModelId).success) {
            throw new RouteError('Choose a supported decision model from Agent router classification settings.', 400);
        }

        const execution = executionPatch.safeParse(patch);

        if (!execution.success) {
            throw new RouteError('Invalid execution limits. Enter whole numbers within the displayed ranges.', 400);
        }

        const validated = compactionPatch.safeParse(patch);

        if (!validated.success) {
            throw new RouteError(
                'Invalid compaction settings. Enter a valid context window, percentage, and model ID.',
                400,
            );
        }

        const codeMode = z.boolean().optional().safeParse(patch.codeMode);

        if (!codeMode.success) {
            throw new RouteError('Code Mode is switched on or off: give true or false.', 400);
        }

        if (patch.conversationTracing !== undefined && typeof patch.conversationTracing !== 'boolean') {
            throw new RouteError('Conversation tracing must be true or false.', 400);
        }

        if (!traceRetentionDays.optional().safeParse(patch.traceRetentionDays).success) {
            throw new RouteError(
                `Trace retention must be a whole number from 1 to ${MAX_TRACE_RETENTION_DAYS} days.`,
                400,
            );
        }

        const coAuthor = gitCoAuthor.optional().safeParse(patch.gitCoAuthor);

        if (!coAuthor.success) {
            throw new RouteError('Enter a co-author as Name <email> on one line, or leave the field blank.', 400);
        }

        const prompt = systemPrompt.optional().safeParse(patch.systemPrompt);

        if (!prompt.success) {
            throw new RouteError('The system prompt must be text or null.', 400);
        }

        const promptPreferences = promptOptions.safeParse(patch);

        if (!promptPreferences.success) {
            throw new RouteError('Invalid system prompt options.', 400);
        }

        const disabled = disabledCustomizations.optional().safeParse(patch.disabledCustomizations);

        if (!disabled.success) {
            throw new RouteError('Invalid disabled customizations', 400);
        }

        const sandboxes = dockerSandboxSettingsSchema.optional().safeParse(patch.dockerSandboxes);

        if (!sandboxes.success) {
            throw new RouteError(sandboxes.error.issues[0]?.message ?? 'Invalid Docker sandbox settings.', 400);
        }

        const next: StoredSettings = {
            ...this.#value,
            ...patch,
            ...validated.data,
            ...execution.data,
            ...terminal.data,
            ...promptPreferences.data,
            dockerSandboxes: sandboxes.data ?? this.#value.dockerSandboxes,
        };

        next.allowExternalHostFilesByDefault =
            next.permissionPreset === 'allow-all' &&
            (patch.allowExternalHostFilesByDefault ?? this.#value.allowExternalHostFilesByDefault) === true;

        delete next.approvedTemporaryDirectory;
        delete next.temporaryDirectoryAvailable;
        delete next.temporaryDirectoryPath;

        if (coAuthor.data !== undefined) {
            next.gitCoAuthor = coAuthor.data;
        }

        if (titleModel.data !== undefined) {
            next.titleModelId = titleModel.data;
        }

        if (prompt.data !== undefined) {
            next.systemPrompt = prompt.data;
        }

        if (patch.externalFolderGrants !== undefined) {
            next.externalFolderGrants = normalizeFolderGrants(
                patch.externalFolderGrants,
                this.#value.externalFolderGrants ?? [],
            );
        }

        mkdirSync(dirname(this.#file), { recursive: true });
        const temporary = `${this.#file}.tmp`;
        writeFileSync(temporary, JSON.stringify({ ...next, approvedTemporaryDirectory }, null, 4), { mode: 0o600 });
        renameSync(temporary, this.#file);
        this.#approvedTemporaryDirectory = approvedTemporaryDirectory;
        this.#value = this.#withTemporaryDirectoryStatus(next);

        for (const listener of this.#listeners) {
            listener(this.#value);
        }

        return this.#value;
    }

    public rememberWorkspace(path: string): void {
        const recent = [path, ...this.#value.recentWorkspaces.filter((entry) => entry !== path)];
        this.update({ recentWorkspaces: recent.slice(0, MAX_RECENT) });
    }

    public forgetWorkspace(path: string): void {
        this.update({ recentWorkspaces: this.#value.recentWorkspaces.filter((entry) => entry !== path) });
    }

    public onChange(listener: (settings: AppSettings) => void): () => void {
        this.#listeners.add(listener);

        return () => this.#listeners.delete(listener);
    }
}
