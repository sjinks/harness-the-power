import { type MastraModelGatewayInterface, ModelRouterLanguageModel } from '@mastra/core/llm';
import type { MastraCompositeStore } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';
import { z } from 'zod';
import type { OllamaGateway } from './models.js';
import type { SettingsStore } from './settings.js';
import { RouteError } from './util.js';

const CATALOG_URL = 'https://models.dev/api.json';
const CATALOG_TTL_MS = 5 * 60_000;
const CATALOG_RETRY_MS = 30_000;
const MAX_MEMORY_CONFIGURATIONS = 32;
const CONTINUATION_GUIDANCE =
    'Preserve confirmed findings, relevant file paths and line ranges, completed inspection, remaining concrete uncertainties, and the next actionable task step. Retain small exact code excerpts needed for an outstanding edit. Distinguish already-inspected code from code still needed. Do not turn a completed investigation into a generic instruction to continue inspecting; when a fix is established, preserve that fix as the next action. Do not invent findings or advance work that has not actually been done.';

const tokens = z.number().int().positive();
const modelLimits = z.object({
    context: tokens,
    input: tokens.optional().catch(undefined),
    output: tokens.optional().catch(undefined),
});
type ModelLimits = z.infer<typeof modelLimits>;
const catalogSchema = z.record(
    z.string(),
    z
        .object({ models: z.record(z.string(), z.unknown()) })
        .optional()
        .catch(undefined),
);

class ModelsDevLimits {
    #limits: Map<string, ModelLimits> | undefined;
    #nextRefresh = 0;
    #refresh: Promise<void> | undefined;

    async get(modelId: string): Promise<ModelLimits | undefined> {
        if (modelId.startsWith('mock/')) {
            return undefined;
        }
        if (Date.now() >= this.#nextRefresh) {
            this.#refresh ??= this.#load().finally(() => {
                this.#refresh = undefined;
            });
        }
        if (!this.#limits) {
            await this.#refresh;
        }
        // ChatGPT is an authentication gateway for the OpenAI models, not a models.dev provider.
        const catalogId = modelId.startsWith('chatgpt/') ? `openai/${modelId.slice('chatgpt/'.length)}` : modelId;
        return this.#limits?.get(catalogId);
    }

    async #load(): Promise<void> {
        try {
            const response = await fetch(CATALOG_URL, { signal: AbortSignal.timeout(3_000) });
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            const body: unknown = await response.json();
            const catalog = catalogSchema.parse(body);
            const limits = new Map<string, ModelLimits>();
            const entry = z.object({ limit: modelLimits });
            for (const [providerId, provider] of Object.entries(catalog)) {
                for (const [modelId, model] of Object.entries(provider?.models ?? {})) {
                    const parsed = entry.safeParse(model);
                    if (parsed.success) {
                        limits.set(`${providerId}/${modelId}`, parsed.data.limit);
                    }
                }
            }
            if (limits.size === 0) {
                throw new Error('The models.dev catalog did not contain any context limits.');
            }
            this.#limits = limits;
            this.#nextRefresh = Date.now() + CATALOG_TTL_MS;
        } catch {
            // A cold cache uses the configured fallback; a warm cache keeps its last successful snapshot.
            this.#nextRefresh = Date.now() + CATALOG_RETRY_MS;
        }
    }
}

/** Leave room for replies, prompt overhead, and the observations already in context. */
function conversationBudget(limits: ModelLimits): number {
    const replyTokens = Math.min(limits.output ?? 8_192, 8_192, Math.ceil(limits.context / 4));
    const inputTokens = Math.min(limits.input ?? Infinity, limits.context - replyTokens);
    return Math.max(2, Math.floor(inputTokens * 0.85));
}

/** Choose a memory configuration on each run while storing all histories and observations together in LibSQL. */
export class CompactionMemory {
    readonly #catalog = new ModelsDevLimits();
    readonly #plain: Memory;
    readonly #memories = new Map<string, Memory>();

    constructor(
        private readonly storage: MastraCompositeStore,
        private readonly settings: SettingsStore,
        private readonly ollama: OllamaGateway,
        private readonly gateways: MastraModelGatewayInterface[],
    ) {
        this.#plain = new Memory({ storage });
    }

    async #limits(modelId: string, fallback: number): Promise<ModelLimits> {
        const [catalog, runningContext] = await Promise.all([
            this.#catalog.get(modelId),
            this.ollama.contextWindow(modelId),
        ]);
        const context = catalog?.context ?? fallback;
        return { ...catalog, context: Math.min(context, runningContext ?? Infinity) };
    }

    async compact(threadId: string, resourceId: string, modelId: string): Promise<boolean> {
        const memory = await this.forModel(modelId);
        const engine = await memory.omEngine;
        if (!engine) {
            throw new RouteError('Conversation compaction is not available.', 409);
        }
        let failed = false;
        const result = await engine.observe({
            threadId,
            resourceId,
            force: true,
            hooks: {
                onObservationEnd: ({ error }) => {
                    failed = error !== undefined;
                },
            },
        });
        if (failed) {
            throw new RouteError('The conversation could not be compacted.', 502);
        }
        return result.observed || result.reflected;
    }

    async recap(threadId: string, resourceId: string, modelId: string): Promise<string> {
        const settings = this.settings.get();
        const summaryModel = settings.compactionModelId ?? modelId;
        const limits = await this.#limits(summaryModel, settings.compactionContextTokens);
        const { summary } = await this.#plain.summarizeThread({
            threadId,
            resourceId,
            model: new ModelRouterLanguageModel(summaryModel, this.gateways),
            maxInputTokens: conversationBudget(limits),
            instructions:
                'Summarize the conversation so far for the user. Include progress, decisions, and open items.',
        });
        return summary;
    }

    async forModel(modelId: string | undefined): Promise<Memory> {
        if (!modelId) {
            return this.#plain;
        }
        const settings = this.settings.get();
        const summaryModel = settings.compactionModelId ?? modelId;
        const fallback = settings.compactionContextTokens;
        const sessionLimits = this.#limits(modelId, fallback);
        const [model, summary] = await Promise.all([
            sessionLimits,
            summaryModel === modelId ? sessionLimits : this.#limits(summaryModel, fallback),
        ]);
        const budget = Math.min(conversationBudget(model), conversationBudget(summary));
        const observationTokens = Math.max(1, Math.min(16_000, Math.floor(budget / 5)));
        const messageTokens = Math.max(
            1,
            Math.floor(((budget - observationTokens) * settings.compactionThresholdPercent) / 100),
        );
        const key = JSON.stringify([summaryModel, messageTokens, observationTokens]);
        const cached = this.#memories.get(key);
        if (cached) {
            return cached;
        }
        const memory = new Memory({
            storage: this.storage,
            options: {
                observationalMemory: {
                    model: () => new ModelRouterLanguageModel(summaryModel, this.gateways),
                    observation: {
                        messageTokens,
                        bufferTokens: false,
                        failurePolicy: 'continue',
                        instruction: CONTINUATION_GUIDANCE,
                    },
                    reflection: { observationTokens, failurePolicy: 'continue', instruction: CONTINUATION_GUIDANCE },
                },
            },
        });
        if (this.#memories.size >= MAX_MEMORY_CONFIGURATIONS) {
            const oldest = this.#memories.keys().next().value;
            if (oldest !== undefined) {
                this.#memories.delete(oldest);
            }
        }
        this.#memories.set(key, memory);
        return memory;
    }
}
