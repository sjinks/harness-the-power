import type { AgentController, AvailableModel, CustomAvailableModel } from '@mastra/core/agent-controller';
import type { ModelInfo } from '../../shared/protocol.js';
import { runtimeEvents } from '../events.js';
import { providerApiKeyName } from '../gateways/provider-api-keys.js';
import type { Logger } from '../log.js';
import type { ModelCapabilitiesStore } from '../model-capabilities.js';
import type { ModelUsageStore } from '../model-usage.js';
import { reasoningEfforts } from '../reasoning.js';
import type { SettingsStore } from '../settings.js';
import { RouteError } from '../util.js';

export type CatalogModel = (AvailableModel | CustomAvailableModel) &
    Pick<ModelInfo, 'displayName' | 'reasoningEfforts' | 'apiKeyProviderName' | 'inputModalities'>;

export const CATALOG_WAIT_MS = 8_000;
/** Shape of a model id that names its provider, such as `ollama/qwen3:8b`. */
const AVAILABLE_ID_PATTERN = /^[\w.-]+\/[\w:.-]+$/u;

interface CatalogOptions {
    source: () => Pick<AgentController, 'listAvailableModels' | 'invalidateAvailableModelsCache'> | undefined;
    applyDefaultModel: (model: string | undefined) => void;
    settings: Pick<SettingsStore, 'get'>;
    modelUsage: Pick<ModelUsageStore, 'counts' | 'track'>;
    modelCapabilities?: Pick<ModelCapabilitiesStore, 'current'>;
    modelDisplayName?: (id: string) => string | undefined;
    log: Pick<Logger, 'warn'>;
}

/**
 * Picks the model a new session starts with: the saved choice, else the most used, else a local Ollama model
 * (usable without credentials), else the newest model of a provider whose key is configured.
 */
function pickDefaultModel(models: (AvailableModel | CustomAvailableModel)[], saved?: string): string | undefined {
    const available = models.filter((model) => model.hasApiKey);

    if (saved && available.some((model) => model.id === saved)) {
        return saved;
    }

    const scripted = available.find((model) => model.id.startsWith('mock/'));

    if (scripted) {
        // The scripted model only exists in test runs, where it is always the one to use.
        return scripted.id;
    }

    const used = available
        .filter((model): model is AvailableModel => 'useCount' in model)
        .filter((model) => model.useCount > 0)
        .sort((a, b) => b.useCount - a.useCount);
    const local = available.find((model) => model.id.startsWith('ollama/'));
    const newest = [...available].sort((a, b) => (b.releaseDate ?? '').localeCompare(a.releaseDate ?? ''));

    return used.at(0)?.id ?? local?.id ?? newest.at(0)?.id;
}

/** One model catalog per runtime, shared by all of the host's workspaces. */
export class WorkspaceModelCatalog {
    #modelCatalog: CatalogModel[] = [];
    #catalogLoad: Promise<CatalogModel[]> | undefined;
    #catalogGeneration = 0;

    readonly #options: CatalogOptions;

    public constructor(options: CatalogOptions) {
        this.#options = options;
    }

    public get hasLoad(): boolean {
        return this.#catalogLoad !== undefined;
    }

    /** Discovery starts only once a controller exists, except for explicit refresh. */
    public start(refresh = false): void {
        if (refresh || (this.#catalogLoad === undefined && this.#options.source())) {
            this.#catalogLoad = this.#loadCatalog(refresh);
        }
    }

    public async waitForToolListing(): Promise<void> {
        this.start();

        if (this.#catalogLoad !== undefined) {
            await Promise.race([
                this.#catalogLoad.catch(() => undefined),
                new Promise<void>((resolve) => {
                    setTimeout(resolve, CATALOG_WAIT_MS);
                }),
            ]);
        }
    }

    /** Resolves a model reference from a custom agent file: a bare name such as `gpt-5.4`, or a full `provider/model` id. */
    public resolveModelReference(reference: string): string | undefined {
        const wanted = reference.trim();

        return (
            this.#modelCatalog.find((model) => model.hasApiKey && model.id === wanted)?.id ??
            this.#modelCatalog.find(
                (model) => model.hasApiKey && model.modelName.toLowerCase() === wanted.toLowerCase(),
            )?.id
        );
    }

    /** The model new sessions start with when neither they nor their agent names one. */
    public defaultModel(): string | undefined {
        return pickDefaultModel(this.#modelCatalog, this.#options.settings.get().defaultModelId);
    }

    #refreshModelUsage(): void {
        this.#modelCatalog = this.#modelCatalog.map((model) => ({
            ...model,
            useCount: this.#options.modelUsage.counts[model.id] ?? 0,
        }));
        this.#options.applyDefaultModel(this.defaultModel());
    }

    async #loadCatalog(refresh = false): Promise<CatalogModel[]> {
        const generation = ++this.#catalogGeneration;
        const source = this.#options.source();

        try {
            if (refresh && source) {
                source.invalidateAvailableModelsCache();
            }

            const models = source ? await source.listAvailableModels() : [];

            if (generation !== this.#catalogGeneration) {
                return this.#modelCatalog;
            }

            this.#modelCatalog = models.map((model) => ({
                ...model,
                displayName: this.#options.modelDisplayName?.(model.id),
                apiKeyProviderName: providerApiKeyName(model.provider),
            }));
            this.#refreshModelUsage();
            runtimeEvents.emit({ type: 'models-changed' });

            return this.#modelCatalog;
        } catch (error) {
            // Leave the load uncached so that a later request tries again.
            if (generation === this.#catalogGeneration) {
                this.#catalogLoad = undefined;
            }

            this.#options.log.warn('Could not load the model catalog', { error: String(error) });

            return this.#modelCatalog;
        }
    }

    /**
     * The models every workspace can use, the same for all of them. The first load may have to download the model
     * catalog; `timeoutMs` bounds how long to wait for a load that is still running, and answers with what is known.
     */
    public async models({ timeoutMs = Infinity, refresh = false } = {}): Promise<CatalogModel[]> {
        this.start(refresh);

        if (this.#catalogLoad !== undefined) {
            await (Number.isFinite(timeoutMs)
                ? Promise.race([
                      this.#catalogLoad,
                      new Promise<void>((resolve) => {
                          setTimeout(resolve, timeoutMs);
                      }),
                  ])
                : this.#catalogLoad);
        }

        this.#refreshModelUsage();
        const overrides = this.#options.modelCapabilities?.current();

        return this.#modelCatalog.map((model) => {
            const override = overrides?.get(model.id);

            return {
                ...model,
                reasoningEfforts: reasoningEfforts(model.id, override?.reasoningEfforts),
                inputModalities: override?.inputModalities,
            };
        });
    }

    /** Record one accepted draft picker choice; session creation must not count it again. */
    public async recordModelSelection(modelId: string): Promise<void> {
        await this.models({ timeoutMs: CATALOG_WAIT_MS });
        const resolved = this.sessionModel(modelId);

        this.trackModelSelection(resolved);
    }

    public trackModelSelection(modelId: string): void {
        this.#options.modelUsage.track(modelId);
        this.#refreshModelUsage();
        runtimeEvents.emit({ type: 'models-changed' });
    }

    /** The model a new session starts with: the one asked for, else the default. Fails with a reason when neither works. */
    public sessionModel(requested: string | undefined): string {
        if (!requested) {
            const model = this.defaultModel();

            if (!model) {
                throw new RouteError(
                    'No model is available. Add a provider API key, or start Ollama, then try again.',
                    400,
                );
            }

            return model;
        }

        const known = this.#modelCatalog.find((model) => model.id === requested);

        if (known && !known.hasApiKey) {
            throw new RouteError(
                `No API key is configured for ${known.provider}. Set ${known.apiKeyEnvVar}, then try again.`,
                400,
            );
        }

        if (known) {
            return known.id;
        }

        const byName = this.resolveModelReference(requested);

        if (byName) {
            return byName;
        }

        if (AVAILABLE_ID_PATTERN.test(requested)) {
            // A full id is taken as given: the catalog can lag behind, for example right after a model is pulled into Ollama.
            return requested;
        }

        throw new RouteError(`Model "${requested}" is not available. Pick one from the model list.`, 400);
    }
}
