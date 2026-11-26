import { ModelsDevGateway } from '@mastra/core/llm';
import type { GatewayLanguageModel, MastraModelGatewayInterface, ProviderConfig } from '@mastra/core/llm';

export const OLLAMA_PROVIDER_ID = 'ollama';

const CACHE_TTL_MS = 15_000;
const PROBE_TIMEOUT_MS = 1_500;

/**
 * Model gateway for a local Ollama server, exposed through Mastra's OpenAI-compatible model support.
 * Models are addressed as `ollama/<tag>`, e.g. `ollama/qwen3:4b`.
 */
export class OllamaGateway implements MastraModelGatewayInterface {
    readonly id = OLLAMA_PROVIDER_ID;
    readonly name = 'Ollama';
    readonly baseUrl: string;
    #cache: { at: number; models: string[]; reachable: boolean } | undefined;

    constructor(baseUrl = process.env.OLLAMA_HOST ?? 'http://127.0.0.1:11434') {
        // Ollama's own `OLLAMA_HOST` may omit the scheme.
        this.baseUrl = baseUrl.startsWith('http') ? baseUrl : `http://${baseUrl}`;
    }

    get reachable(): boolean {
        return this.#cache?.reachable ?? false;
    }

    /** Lists installed models, probing the server at most once per TTL so the model picker stays cheap. */
    async listModels(): Promise<{ reachable: boolean; models: string[] }> {
        if (this.#cache && Date.now() - this.#cache.at < CACHE_TTL_MS) {
            return { reachable: this.#cache.reachable, models: [...this.#cache.models] };
        }
        try {
            const response = await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            const body = (await response.json()) as { models?: Array<{ name?: string }> };
            const models = (body.models ?? [])
                .map((model) => model.name)
                .filter((name): name is string => typeof name === 'string' && name.length > 0)
                .sort();
            this.#cache = { at: Date.now(), models, reachable: true };
        } catch {
            this.#cache = { at: Date.now(), models: [], reachable: false };
        }
        return { reachable: this.#cache.reachable, models: [...this.#cache.models] };
    }

    invalidate(): void {
        this.#cache = undefined;
    }

    handlesModel(modelId: string): boolean {
        return modelId.startsWith(`${this.id}/`);
    }

    async fetchProviders(): Promise<Record<string, ProviderConfig>> {
        const { models } = await this.listModels();
        if (models.length === 0) {
            return {};
        }
        return {
            [OLLAMA_PROVIDER_ID]: {
                name: 'Ollama',
                url: `${this.baseUrl}/v1`,
                apiKeyEnvVar: 'OLLAMA_API_KEY',
                apiKeyHeader: 'Authorization',
                models,
                gateway: this.id,
            },
        };
    }

    buildUrl(): string {
        return `${this.baseUrl}/v1`;
    }

    async getApiKey(): Promise<string> {
        return 'ollama';
    }

    async resolveAuth(): Promise<{ apiKey: string; source: 'gateway' }> {
        return { apiKey: 'ollama', source: 'gateway' };
    }

    async resolveLanguageModel({
        modelId,
        providerId,
        apiKey,
    }: {
        modelId: string;
        providerId: string;
        apiKey: string;
    }): Promise<GatewayLanguageModel> {
        const delegate = new ModelsDevGateway({
            [OLLAMA_PROVIDER_ID]: {
                name: 'Ollama',
                url: `${this.baseUrl}/v1`,
                apiKeyEnvVar: 'OLLAMA_API_KEY',
                apiKeyHeader: 'Authorization',
                models: [modelId],
                gateway: this.id,
            },
        });
        return delegate.resolveLanguageModel({ modelId, providerId, apiKey, headers: {} });
    }

    serializeForSpan(): { id: string; name: string } {
        return { id: this.id, name: this.name };
    }
}
