import { createOpenAI } from '@ai-sdk/openai';
import {
    type GatewayAuthRequest,
    type GatewayAuthResult,
    ModelsDevGateway,
    PROVIDER_REGISTRY,
    type ProviderConfig,
    parseModelString,
} from '@mastra/core/llm';
import { supportsDaybreakBlue } from '../../shared/daybreak.js';
import { daybreakCallOptions, fetchWithDaybreak } from '../daybreak.js';

const bundledProviders = Object.fromEntries(
    Object.entries(PROVIDER_REGISTRY).filter(([, config]) => config.gateway === 'models.dev'),
);

// Pass explicit defaults so SDKs cannot use a base URL supplied by a workspace's environment.
const defaultUrls = new Map([
    ['openai', 'https://api.openai.com/v1'],
    ['anthropic', 'https://api.anthropic.com/v1'],
    ['google', 'https://generativelanguage.googleapis.com/v1beta'],
    ['xai', 'https://api.x.ai/v1'],
    ['cerebras', 'https://api.cerebras.ai/v1'],
    ['deepinfra', 'https://api.deepinfra.com/v1'],
    ['togetherai', 'https://api.together.xyz/v1'],
    ['perplexity', 'https://api.perplexity.ai'],
]);

function isFixedHttpsUrl(url: string | undefined): url is string {
    return Boolean(url?.startsWith('https://') && !url.includes('${'));
}

export function providerApiKeyName(provider: string): string | undefined {
    const providers: Partial<typeof bundledProviders> = bundledProviders;
    const config = providers[provider];
    const url = config?.url ?? defaultUrls.get(provider);

    return config?.apiKeyEnvVar.length && isFixedHttpsUrl(url) ? config.name : undefined;
}

class PublishedEndpointGateway extends ModelsDevGateway {
    public override buildUrl(routerId: string): string {
        const { provider, modelId } = parseModelString(routerId);
        const config = provider ? bundledProviders[provider] : undefined;
        const overrides: Partial<NonNullable<ProviderConfig['modelOverrides']>> | undefined = config?.modelOverrides;
        const url = overrides?.[modelId]?.api ?? config?.url ?? defaultUrls.get(provider ?? '');

        if (!isFixedHttpsUrl(url)) {
            throw new Error('This model has no fixed HTTPS endpoint for saved API keys.');
        }

        return url;
    }
}

const SAVED_KEY_HEADER = 'x-htp-saved-provider-key';

export class ProviderApiKeyGateway extends ModelsDevGateway {
    readonly #published = new PublishedEndpointGateway(bundledProviders);
    #catalog: Record<string, ProviderConfig> | undefined;
    #catalogLoad: Promise<Record<string, ProviderConfig>> | undefined;
    #nextCatalogLoad = 0;

    public constructor(
        private readonly savedKey: (provider: string) => string | undefined,
        private readonly providerCatalog?: Record<string, ProviderConfig>,
    ) {
        super(bundledProviders);
    }

    public override async fetchProviders(): Promise<Record<string, ProviderConfig>> {
        if (this.providerCatalog) {
            return this.providerCatalog;
        }

        // Mastra treats a supplied gateway as local. Keep the public catalog cached across credential changes.
        if (!this.#catalogLoad && Date.now() >= this.#nextCatalogLoad) {
            this.#catalogLoad = super
                .fetchProviders()
                .then(
                    (catalog) => {
                        this.#catalog = catalog;
                        this.#nextCatalogLoad = Date.now() + 5 * 60_000;

                        return catalog;
                    },
                    () => {
                        this.#nextCatalogLoad = Date.now() + 60_000;
                        this.#catalog ??= bundledProviders;

                        return this.#catalog;
                    },
                )
                .finally(() => {
                    this.#catalogLoad = undefined;
                });
        }

        return this.#catalog ?? (await this.#catalogLoad) ?? bundledProviders;
    }

    public resolveAuth({ providerId }: GatewayAuthRequest): GatewayAuthResult | undefined {
        const apiKey = providerApiKeyName(providerId) ? this.savedKey(providerId) : undefined;

        // Carry the credential source through Mastra's auth resolution during key replacement or removal.
        return apiKey ? { apiKey, headers: { [SAVED_KEY_HEADER]: '1' } } : undefined;
    }

    public override resolveLanguageModel(args: Parameters<ModelsDevGateway['resolveLanguageModel']>[0]) {
        const { [SAVED_KEY_HEADER]: saved, ...headers } = args.headers ?? {};
        const id = `${args.providerId}/${args.modelId}`;

        if (args.providerId === 'openai' && supportsDaybreakBlue(id)) {
            const model = createOpenAI({
                apiKey: args.apiKey,
                baseURL: (saved ? this.#published : this).buildUrl(id),
                headers,
                fetch: fetchWithDaybreak,
            }).responses(args.modelId);

            return Promise.resolve({
                specificationVersion: model.specificationVersion,
                modelId: model.modelId,
                provider: model.provider,
                supportedUrls: model.supportedUrls,
                doStream: (options: Parameters<typeof model.doStream>[0]) =>
                    model.doStream(daybreakCallOptions(options)),
                doGenerate: (options: Parameters<typeof model.doGenerate>[0]) =>
                    model.doGenerate(daybreakCallOptions(options)),
            });
        }

        return saved ? this.#published.resolveLanguageModel({ ...args, headers }) : super.resolveLanguageModel(args);
    }
}
