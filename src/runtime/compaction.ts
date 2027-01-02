import { randomUUID } from 'node:crypto';
import { type MastraDBMessage } from '@mastra/core/agent';
import type { AgentControllerEvent } from '@mastra/core/agent-controller';
import { type MastraModelGatewayInterface, ModelRouterLanguageModel } from '@mastra/core/llm';
import type { MastraCompositeStore } from '@mastra/core/storage';
import { z } from 'zod';
import type { ContextMessage, ContextWindowSnapshot, ContextWindowUsage } from '../shared/context-window.js';
import {
    CODEX_CONTEXT_PERCENT,
    type CompactionStrategy,
    DEFAULT_CODEX_KEEP_USER_TOKENS,
    DEFAULT_PI_KEEP_RECENT_TOKENS,
    DEFAULT_PI_RESERVE_TOKENS,
} from '../shared/compaction.js';
import type { OllamaGateway } from './models.js';
import type { ModelCapabilitiesStore } from './model-capabilities.js';
import type { SettingsStore } from './settings.js';
import { observationSkillsProjection } from './skills-guidance.js';
import { RouteError } from './util.js';
import { ContextMemory } from './context-memory.js';
import { RollingMemory } from './rolling-compaction.js';
import {
    CAVEMAN_GUIDANCE,
    CONTINUATION_GUIDANCE,
    RECALL_INSTRUCTIONS,
    RECAP_INSTRUCTIONS,
} from './prompts/compaction.js';

const CATALOG_URL = 'https://models.dev/api.json';
const CATALOG_TTL_MS = 5 * 60_000;
const CATALOG_RETRY_MS = 30_000;
const MAX_MEMORY_CONFIGURATIONS = 32;

const tokens = z.number().int().positive();
const modelLimits = z.object({
    context: tokens,
    input: tokens.optional().catch(undefined),
    output: tokens.optional().catch(undefined),
});

type ModelLimits = z.infer<typeof modelLimits>;
type EffectiveLimits = ModelLimits & {
    outputOverride?: number;
    contextWindow: number;
    source: ContextWindowUsage['limitSource'];
};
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

    public async get(modelId: string): Promise<ModelLimits | undefined> {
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

            const body = await response.json();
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
function conversationBudget(limits: EffectiveLimits): number {
    const replyTokens =
        limits.outputOverride !== undefined && limits.outputOverride < limits.context
            ? limits.outputOverride
            : Math.min(limits.output ?? 8_192, 8_192, Math.ceil(limits.context / 4));
    const inputTokens = Math.min(limits.input ?? Infinity, limits.context - replyTokens);

    return Math.max(2, Math.floor(inputTokens * 0.85));
}

const CONTEXT_LIMITATIONS = [
    'This is retained memory from storage, not the full input to the next model request.',
    'Agent and mode instructions, tool schemas, and transient or in-flight processor additions are excluded.',
    'Token counts are local estimates of retained memory, not provider-reported prompt usage.',
    'A previously recorded model request, when present, reflects that earlier inference only.',
];

function contextMessage({ id, role, content }: MastraDBMessage): ContextMessage {
    return { id, role, content };
}

/** Choose a memory configuration on each run while storing all histories and observations together in LibSQL. */
export class CompactionMemory {
    readonly #catalog: ModelsDevLimits | undefined;
    readonly #plain: ContextMemory;
    readonly #memories = new Map<string, ContextMemory>();
    readonly #workingBudgets = new WeakMap<ContextMemory, number>();
    readonly #thresholds = new WeakMap<ContextMemory, number>();
    readonly #strategies = new WeakMap<ContextMemory, CompactionStrategy>();

    public constructor(
        private readonly storage: MastraCompositeStore,
        private readonly settings: SettingsStore,
        private readonly ollama: OllamaGateway,
        private readonly gateways: MastraModelGatewayInterface[],
        private readonly overrides?: ModelCapabilitiesStore,
        liveCatalog = true,
    ) {
        this.#catalog = liveCatalog ? new ModelsDevLimits() : undefined;
        this.#plain = new ContextMemory({ storage });
    }

    async #limits(modelId: string, fallback: number): Promise<EffectiveLimits> {
        const [catalog, runningContext] = await Promise.all([
            this.#catalog?.get(modelId),
            this.ollama.contextWindow(modelId),
        ]);
        const override = this.overrides?.current().get(modelId);
        const outputOverride = override?.maxOutputTokens;

        if (override?.contextWindowTokens !== undefined) {
            const context = Math.min(override.contextWindowTokens, runningContext ?? Infinity);

            return {
                output: catalog?.output,
                outputOverride,
                context,
                contextWindow: context,
                source: context < override.contextWindowTokens ? 'ollama' : 'override',
            };
        }

        const context = Math.min(catalog?.context ?? fallback, runningContext ?? Infinity);

        // Preserve the conservative compaction budget. The gauge can report a known active allocation
        // even when it exceeds the budget's configured unknown-model fallback.
        if (runningContext !== undefined && (!catalog || runningContext <= catalog.context)) {
            return { ...catalog, outputOverride, context, contextWindow: runningContext, source: 'ollama' };
        }

        return {
            ...catalog,
            outputOverride,
            context,
            contextWindow: context,
            source: catalog ? 'catalog' : 'fallback',
        };
    }

    /** Known input budget for automatic route eligibility, excluding estimated output capacity. */
    public async routingInputBudget(modelId: string): Promise<number | undefined> {
        const limits = await this.#limits(modelId, this.settings.get().compactionContextTokens);

        if (limits.source === 'fallback') {
            return undefined;
        }

        return Math.min(limits.input ?? Infinity, limits.contextWindow - (limits.outputOverride ?? limits.output ?? 0));
    }

    async #readContext(threadId: string, resourceId: string, modelId: string | undefined) {
        const fallback = this.settings.get().compactionContextTokens;
        const [memory, limits] = await Promise.all([
            this.forModel(modelId),
            modelId ? this.#limits(modelId, fallback) : { contextWindow: fallback, source: 'fallback' as const },
        ]);
        const context = await memory.getContext({ threadId, resourceId });
        const threshold = this.#thresholds.get(memory);
        const usage: ContextWindowUsage = {
            modelId: modelId ?? null,
            contextWindowTokens: limits.contextWindow,
            workingContextTokens: this.#workingBudgets.get(memory) ?? null,
            limitSource: limits.source,
            ...memory.estimate(context, modelId),
            compactionThresholdTokens: typeof threshold === 'number' ? threshold : null,
            compactionStrategy: this.#strategies.get(memory) ?? null,
            hasObservations: context.hasObservations,
            updatedAt: new Date().toISOString(),
        };

        return { context, usage };
    }

    public async contextWindow(
        threadId: string,
        resourceId: string,
        modelId: string | undefined,
    ): Promise<ContextWindowUsage> {
        return (await this.#readContext(threadId, resourceId, modelId)).usage;
    }

    public async context(
        threadId: string,
        resourceId: string,
        modelId: string | undefined,
    ): Promise<ContextWindowSnapshot> {
        const { context, usage } = await this.#readContext(threadId, resourceId, modelId);

        return {
            usage,
            scope: 'memory',
            capturedAt: usage.updatedAt,
            limitations: CONTEXT_LIMITATIONS,
            systemMessage: context.systemMessage,
            messages: context.messages.map(contextMessage),
            continuationMessage: context.continuationMessage && contextMessage(context.continuationMessage),
            otherThreadsContext: context.otherThreadsContext,
        };
    }

    public async compact(
        threadId: string,
        resourceId: string,
        modelId: string,
        emit?: (event: AgentControllerEvent) => void,
    ): Promise<boolean> {
        const memory = await this.forModel(modelId);

        if (memory instanceof RollingMemory) {
            const failures = new Set<string>();
            const compacted = await memory.compact(threadId, resourceId, (event) => {
                if (event.type === 'om_observation_failed') {
                    failures.add(event.type);
                }

                emit?.(event);
            });

            if (failures.size > 0) {
                throw new RouteError('The conversation could not be compacted.', 502);
            }

            return compacted;
        }

        const engine = await memory.omEngine;

        if (!engine) {
            throw new RouteError('Conversation compaction is not available.', 409);
        }

        const failures = new Set<string>();
        const initial = emit
            ? await memory
                  .getContext({ threadId, resourceId })
                  .then((context) => memory.estimate(context, modelId))
                  .catch(() => undefined)
            : undefined;
        const observationId = randomUUID();
        const reflectionId = randomUUID();
        let observationStart: number | undefined;
        let reflectionStart: number | undefined;
        // These are telemetry hooks, not transforms. Never include raw observations or provider errors in events.
        const record = () => engine.getRecord(threadId, resourceId).catch(() => null);
        const observationFailed = () => {
            failures.add('observation');

            if (observationStart !== undefined) {
                const durationMs = Date.now() - observationStart;
                observationStart = undefined;
                emit?.({
                    type: 'om_observation_failed',
                    cycleId: observationId,
                    durationMs,
                    error: 'The conversation could not be compacted.',
                });
            }
        };
        const reflectionFailed = () => {
            failures.add('reflection');

            if (reflectionStart !== undefined) {
                const durationMs = Date.now() - reflectionStart;
                reflectionStart = undefined;
                emit?.({
                    type: 'om_reflection_failed',
                    cycleId: reflectionId,
                    durationMs,
                    error: 'The conversation observations could not be compressed.',
                });
            }
        };
        const result = await engine
            .observe({
                threadId,
                resourceId,
                // Supply Mastra's filtered history: the storage-backed observe path can reload
                // already observed messages at its inclusive timestamp boundary.
                messages: await engine.loadUnobservedMessages({ threadId, resourceId }),
                force: true,
                hooks: {
                    onObservationStart: () => {
                        observationStart = Date.now();
                        emit?.({
                            type: 'om_observation_start',
                            cycleId: observationId,
                            operationType: 'observation',
                            tokensToObserve: initial?.messageTokens ?? 0,
                        });
                    },
                    onObservationEnd: ({ error }) => {
                        if (error) {
                            observationFailed();
                        }
                        // An error-free end hook can still mean that no observation was committed.
                        // Publish success only after observing the engine's actual outcome.
                    },
                    onReflectionStart: async () => {
                        reflectionStart = Date.now();

                        if (emit) {
                            const current = await record();
                            emit({
                                type: 'om_reflection_start',
                                cycleId: reflectionId,
                                tokensToReflect: current?.observationTokenCount ?? 0,
                            });
                        }
                    },
                    onReflectionEnd: async ({ error }) => {
                        if (error) {
                            reflectionFailed();
                        } else if (reflectionStart !== undefined) {
                            const durationMs = Date.now() - reflectionStart;
                            reflectionStart = undefined;

                            if (emit) {
                                const updated = await record();
                                emit({
                                    type: 'om_reflection_end',
                                    cycleId: reflectionId,
                                    durationMs,
                                    compressedTokens: updated?.observationTokenCount ?? 0,
                                });
                            }
                        }
                    },
                },
            })
            .catch((error: unknown) => {
                if (reflectionStart !== undefined) {
                    reflectionFailed();
                }

                if (observationStart !== undefined) {
                    observationFailed();
                }

                if (failures.size > 0) {
                    throw new RouteError('The conversation could not be compacted.', 502);
                }

                throw error;
            });

        if (observationStart !== undefined && emit) {
            const durationMs = Date.now() - observationStart;

            if (result.observed) {
                const updated = await record();
                emit({
                    type: 'om_observation_end',
                    cycleId: observationId,
                    durationMs,
                    tokensObserved: initial?.messageTokens ?? 0,
                    observationTokens: updated?.observationTokenCount ?? 0,
                });
            } else {
                emit({
                    type: 'om_observation_failed',
                    cycleId: observationId,
                    durationMs,
                    error: 'No new observations were committed.',
                });
            }
        }

        if (failures.size > 0) {
            throw new RouteError('The conversation could not be compacted.', 502);
        }

        return result.observed || result.reflected;
    }

    public async recap(threadId: string, resourceId: string, modelId: string): Promise<string> {
        const settings = this.settings.get();
        const summaryModel = settings.compactionModelId ?? modelId;
        const limits = await this.#limits(summaryModel, settings.compactionContextTokens);
        const { summary } = await this.#plain.summarizeThread({
            threadId,
            resourceId,
            model: new ModelRouterLanguageModel(summaryModel, this.gateways),
            maxInputTokens: conversationBudget(limits),
            instructions: RECAP_INSTRUCTIONS,
        });

        return summary;
    }

    public async forModel(modelId: string | undefined): Promise<ContextMemory> {
        if (!modelId) {
            return this.#plain;
        }

        const settings = this.settings.get();
        const summaryModel = settings.compactionModelId ?? modelId;
        const strategy = settings.compactionStrategy ?? 'observational';
        const reflectorModel = settings.compactionReflectorModelId ?? summaryModel;
        const fallback = settings.compactionContextTokens;
        const sessionLimits = this.#limits(modelId, fallback);
        const [model, summary, reflector] = await Promise.all([
            sessionLimits,
            summaryModel === modelId ? sessionLimits : this.#limits(summaryModel, fallback),
            strategy === 'observational' ? this.#limits(reflectorModel, fallback) : sessionLimits,
        ]);
        const budget = Math.min(
            settings.workingContextTokens ?? Infinity,
            conversationBudget(model),
            conversationBudget(summary),
        );

        if (strategy !== 'observational') {
            // Small models must retain useful raw context rather than triggering at one token.
            const reserve = Math.min(
                settings.compactionReserveTokens ?? DEFAULT_PI_RESERVE_TOKENS,
                Math.floor(budget / 2),
            );
            const threshold =
                strategy === 'pi'
                    ? Math.max(1, budget - reserve)
                    : Math.max(
                          1,
                          Math.min(
                              Math.floor((budget * CODEX_CONTEXT_PERCENT) / 100),
                              settings.compactionCodexMaxTokens ?? Infinity,
                          ),
                      );
            const target =
                strategy === 'pi'
                    ? (settings.compactionKeepRecentTokens ?? DEFAULT_PI_KEEP_RECENT_TOKENS)
                    : (settings.compactionCodexKeepUserTokens ?? DEFAULT_CODEX_KEEP_USER_TOKENS);
            const config = {
                strategy,
                modelId,
                summaryModelId: summaryModel,
                budget,
                threshold,
                keepRecentTokens: Math.min(target, threshold - 1),
            };
            const key = JSON.stringify(config);
            const cached = this.#memories.get(key);

            if (cached) {
                return cached;
            }

            const memory = new RollingMemory(this.storage, this.gateways, config);
            this.#remember(key, memory, budget, threshold, strategy);

            return memory;
        }

        const automaticObservations = Math.max(1, Math.min(16_000, Math.floor(budget / 5)));
        const observationTokens = Math.max(
            1,
            Math.min(
                settings.compactionObservationTokens ?? automaticObservations,
                Math.floor(budget / 2),
                conversationBudget(reflector),
            ),
        );
        const messageTokens = Math.max(
            1,
            Math.min(
                settings.compactionMessageTokens ??
                    Math.floor(((budget - observationTokens) * settings.compactionThresholdPercent) / 100),
                budget - observationTokens,
            ),
        );
        const attachments = settings.compactionObserveAttachments ?? 'sdk-default';
        const caveman = settings.compactionCaveman ?? false;
        const instruction = caveman ? `${CONTINUATION_GUIDANCE}\n\n${CAVEMAN_GUIDANCE}` : CONTINUATION_GUIDANCE;
        const key = JSON.stringify([
            strategy,
            summaryModel,
            reflectorModel,
            budget,
            messageTokens,
            observationTokens,
            attachments,
            caveman,
        ]);
        const cached = this.#memories.get(key);

        if (cached) {
            return cached;
        }

        const memory = new ContextMemory({
            storage: this.storage,
            options: {
                observationalMemory: {
                    retrieval: {
                        scope: 'thread',
                        instructions: RECALL_INSTRUCTIONS,
                    },
                    hooks: { beforeObservation: observationSkillsProjection(this.storage) },
                    observation: {
                        model: () => new ModelRouterLanguageModel(summaryModel, this.gateways),
                        messageTokens,
                        ...(attachments !== 'sdk-default' && { observeAttachments: attachments }),
                        bufferTokens: false,
                        failurePolicy: 'continue',
                        instruction,
                    },
                    reflection: {
                        model: () => new ModelRouterLanguageModel(reflectorModel, this.gateways),
                        observationTokens,
                        failurePolicy: 'continue',
                        instruction,
                    },
                },
            },
        });

        this.#remember(key, memory, budget, messageTokens, strategy);

        return memory;
    }

    #remember(key: string, memory: ContextMemory, budget: number, threshold: number, strategy: CompactionStrategy) {
        if (this.#memories.size >= MAX_MEMORY_CONFIGURATIONS) {
            const oldest = this.#memories.keys().next().value;

            if (oldest !== undefined) {
                this.#memories.delete(oldest);
            }
        }

        this.#memories.set(key, memory);
        this.#workingBudgets.set(memory, budget);
        this.#thresholds.set(memory, threshold);
        this.#strategies.set(memory, strategy);
    }
}
