import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import {
    DEFAULT_COMPACTION_CONTEXT_TOKENS,
    DEFAULT_COMPACTION_THRESHOLD_PERCENT,
    MAX_COMPACTION_CONTEXT_TOKENS,
    MIN_COMPACTION_CONTEXT_TOKENS,
} from '../shared/compaction.js';
import type { AppSettings } from '../shared/protocol.js';
import { RouteError } from './util.js';

const contextTokens = z.number().int().min(MIN_COMPACTION_CONTEXT_TOKENS).max(MAX_COMPACTION_CONTEXT_TOKENS);
const thresholdPercent = z.number().int().min(1).max(100);
const modelId = z
    .string()
    .trim()
    .min(1)
    .regex(/^[^/\s]+\/[^/\s]\S*$/u)
    .nullable();
const compactionPatch = z
    .object({
        compactionContextTokens: contextTokens,
        compactionThresholdPercent: thresholdPercent,
        compactionModelId: modelId,
    })
    .partial();

const DEFAULTS: AppSettings = {
    recentWorkspaces: [],
    trustedWorkspaces: [],
    permissionPreset: 'manual',
    compactionContextTokens: DEFAULT_COMPACTION_CONTEXT_TOKENS,
    compactionThresholdPercent: DEFAULT_COMPACTION_THRESHOLD_PERCENT,
};

const MAX_RECENT = 20;

/** Application preferences in the data directory. Sessions live in Mastra storage. */
export class SettingsStore {
    readonly #file: string;
    #value: AppSettings;
    readonly #listeners = new Set<(settings: AppSettings) => void>();

    constructor(file: string) {
        this.#file = file;
        const saved = this.#read();
        this.#value = {
            ...DEFAULTS,
            ...saved,
            compactionContextTokens: contextTokens
                .catch(DEFAULTS.compactionContextTokens)
                .parse(saved.compactionContextTokens),
            compactionThresholdPercent: thresholdPercent
                .catch(DEFAULTS.compactionThresholdPercent)
                .parse(saved.compactionThresholdPercent),
            compactionModelId: modelId.optional().catch(undefined).parse(saved.compactionModelId),
        };
    }

    #read(): Partial<AppSettings> {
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

    get(): AppSettings {
        return this.#value;
    }

    update(patch: Partial<AppSettings>): AppSettings {
        const validated = compactionPatch.safeParse(patch);
        if (!validated.success) {
            throw new RouteError(
                'Invalid compaction settings. Enter a valid context window, percentage, and model ID.',
                400,
            );
        }
        const next = { ...this.#value, ...patch, ...validated.data };
        mkdirSync(dirname(this.#file), { recursive: true });
        const temporary = `${this.#file}.tmp`;
        writeFileSync(temporary, JSON.stringify(next, null, 4));
        renameSync(temporary, this.#file);
        this.#value = next;
        for (const listener of this.#listeners) {
            listener(this.#value);
        }
        return this.#value;
    }

    rememberWorkspace(path: string): void {
        const recent = [path, ...this.#value.recentWorkspaces.filter((entry) => entry !== path)];
        this.update({ recentWorkspaces: recent.slice(0, MAX_RECENT) });
    }

    forgetWorkspace(path: string): void {
        this.update({ recentWorkspaces: this.#value.recentWorkspaces.filter((entry) => entry !== path) });
    }

    onChange(listener: (settings: AppSettings) => void): () => void {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }
}
