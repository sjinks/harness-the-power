import { ModelsDevGateway } from '@mastra/core/llm';
import type { GatewayLanguageModel, MastraModelGatewayInterface, ProviderConfig } from '@mastra/core/llm';
import { z } from 'zod';

export const OLLAMA_PROVIDER_ID = 'ollama';

const CACHE_TTL_MS = 15_000;
const PROBE_TIMEOUT_MS = 1_500;
const runningModels = z.object({ models: z.array(z.unknown()) });
const runningModel = z.object({ model: z.string(), context_length: z.number().int().positive() });

/**
 * Model gateway for a local Ollama server, exposed through Mastra's OpenAI-compatible model support.
 * Models are addressed as `ollama/<tag>`, e.g. `ollama/qwen3:4b`.
 */
export class OllamaGateway implements MastraModelGatewayInterface {
    public readonly id = OLLAMA_PROVIDER_ID;
    public readonly name = 'Ollama';
    public readonly baseUrl: string;
    #cache: { at: number; models: string[]; reachable: boolean } | undefined;
    #runningContexts: { expires: number; values: Promise<Map<string, number>> } | undefined;

    public constructor(baseUrl = process.env.OLLAMA_HOST ?? 'http://127.0.0.1:11434') {
        // Ollama's own `OLLAMA_HOST` may omit the scheme.
        this.baseUrl = baseUrl.startsWith('http') ? baseUrl : `http://${baseUrl}`;
    }

    public get reachable(): boolean {
        return this.#cache?.reachable ?? false;
    }

    /** Lists installed models, probing the server at most once per TTL so the model picker stays cheap. */
    public async listModels(): Promise<{ reachable: boolean; models: string[] }> {
        if (this.#cache && Date.now() - this.#cache.at < CACHE_TTL_MS) {
            return { reachable: this.#cache.reachable, models: [...this.#cache.models] };
        }

        try {
            const response = await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });

            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }

            const body = (await response.json()) as { models?: { name?: string }[] };
            const models = (body.models ?? [])
                .map((model) => model.name)
                .filter((name): name is string => typeof name === 'string' && name.length > 0)
                .sort((a, b) => Number(a > b) - Number(a < b));

            this.#cache = { at: Date.now(), models, reachable: true };
        } catch {
            this.#cache = { at: Date.now(), models: [], reachable: false };
        }

        return { reachable: this.#cache.reachable, models: [...this.#cache.models] };
    }

    public invalidate(): void {
        this.#cache = undefined;
        this.#runningContexts = undefined;
    }

    /** Ollama can allocate a smaller window than the model advertises. */
    public async contextWindow(modelId: string): Promise<number | undefined> {
        if (!this.handlesModel(modelId)) {
            return undefined;
        }

        if (!this.#runningContexts || Date.now() >= this.#runningContexts.expires) {
            this.#runningContexts = { expires: Date.now() + CACHE_TTL_MS, values: this.#probeRunningContexts() };
        }

        const contexts = await this.#runningContexts.values;

        return contexts.get(modelId.slice(this.id.length + 1));
    }

    async #probeRunningContexts(): Promise<Map<string, number>> {
        const contexts = new Map<string, number>();

        try {
            const response = await fetch(`${this.baseUrl}/api/ps`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });

            if (!response.ok) {
                return contexts;
            }

            const body = await response.json();

            for (const candidate of runningModels.parse(body).models) {
                const parsed = runningModel.safeParse(candidate);

                if (parsed.success) {
                    contexts.set(parsed.data.model, parsed.data.context_length);
                }
            }
        } catch {
            // Older servers or unloaded models use the catalog or configured fallback.
        }

        return contexts;
    }

    public handlesModel(modelId: string): boolean {
        return modelId.startsWith(`${this.id}/`);
    }

    public async fetchProviders(): Promise<Record<string, ProviderConfig>> {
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

    public buildUrl(): string {
        return `${this.baseUrl}/v1`;
    }

    public async getApiKey(): Promise<string> {
        return 'ollama';
    }

    public async resolveAuth(): Promise<{ apiKey: string; source: 'gateway' }> {
        return { apiKey: 'ollama', source: 'gateway' };
    }

    public async resolveLanguageModel({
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

    public serializeForSpan(): { id: string; name: string } {
        return { id: this.id, name: this.name };
    }
}
