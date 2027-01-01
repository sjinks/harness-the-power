import { createOpenAI } from '@ai-sdk/openai';
import type { MastraModelGatewayInterface, ProviderConfig } from '@mastra/core/llm';
import { z } from 'zod';
import type { ChatGptAccess } from '../../shared/chatgpt.js';
import { daybreakCallOptions, fetchWithDaybreak } from '../daybreak.js';
import { createLogger } from '../log.js';
import { reasoningEfforts } from '../reasoning.js';

const API = 'https://api.openai.com/v1';
const PROVIDER = 'chatgpt';
const modelsSchema = z.object({
    models: z.array(z.object({ slug: z.string().min(1), display_name: z.string(), visibility: z.string() })),
});
const streamingBody = z.looseObject({ input: z.array(z.unknown()), stream: z.literal(true) });
const unsupportedFields = new Set([
    'background',
    'conversation',
    'max_output_tokens',
    'max_tool_calls',
    'metadata',
    'moderation',
    'multi_agent',
    'prompt',
    'prompt_cache_retention',
    'previous_response_id',
    'safety_identifier',
    'temperature',
    'top_logprobs',
    'top_p',
    'truncation',
    'user',
]);

export class ChatGptGateway implements MastraModelGatewayInterface {
    public readonly id = PROVIDER;
    public readonly name = 'ChatGPT';
    readonly #log = createLogger('chatgpt');
    #displayNames = new Map<string, string>();
    #catalogGeneration = 0;

    public constructor(
        private readonly access: () => Promise<ChatGptAccess | undefined>,
        private readonly reasoningOverride?: (id: string) => string[] | undefined,
    ) {}

    public invalidate(): void {
        this.#catalogGeneration += 1;
        this.#displayNames.clear();
    }

    public displayName(modelId: string): string | undefined {
        return modelId.startsWith(`${PROVIDER}/`)
            ? this.#displayNames.get(modelId.slice(PROVIDER.length + 1))
            : undefined;
    }

    public handlesModel(id: string): boolean {
        return id.startsWith(`${PROVIDER}/`);
    }

    public buildUrl(): string {
        return API;
    }

    public async getApiKey(): Promise<string> {
        // Mastra checks this value for availability and uses it as a model cache key.
        return (await this.access())?.accountId ?? '';
    }

    public async fetchProviders(): Promise<Record<string, ProviderConfig>> {
        const generation = this.#catalogGeneration;

        try {
            const access = await this.access();

            if (!access) {
                return {};
            }

            const response = await fetch(`${API}/models`, {
                headers: { Authorization: `Bearer ${access.accessToken}` },
                redirect: 'error',
                signal: AbortSignal.timeout(8_000),
            });

            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }

            const body: unknown = await response.json();
            const catalog = modelsSchema.parse(body);

            if (generation !== this.#catalogGeneration) {
                return {};
            }

            const models = catalog.models.filter((model) => model.visibility === 'list');
            this.#displayNames = new Map(models.map((model) => [model.slug, model.display_name]));

            return {
                [PROVIDER]: {
                    name: this.name,
                    gateway: this.id,
                    apiKeyEnvVar: '',
                    models: [...this.#displayNames.keys()],
                },
            };
        } catch (error) {
            this.#log.warn('Could not list ChatGPT models', {
                error: error instanceof Error ? error.name : 'Unknown error',
            });

            return {};
        }
    }

    public resolveLanguageModel({ modelId, apiKey: accountId }: { modelId: string; apiKey: string }) {
        const model = createOpenAI({
            apiKey: 'chatgpt',
            baseURL: API,
            fetch: async (url, init) => {
                let target;

                if (typeof url === 'string') {
                    target = url;
                } else if (url instanceof URL) {
                    target = url.href;
                } else {
                    target = url.url;
                }

                if (target !== `${API}/responses` || typeof init?.body !== 'string') {
                    throw new Error('Unexpected ChatGPT model request.');
                }

                const access = await this.access();

                if (access?.accountId !== accountId) {
                    throw new Error('The ChatGPT account changed or signed out. Retry with the active account.');
                }

                const body: unknown = JSON.parse(init.body);
                const payload = Object.fromEntries(
                    Object.entries(streamingBody.parse(body)).filter(([field]) => !unsupportedFields.has(field)),
                );

                payload.store = false;
                const headers = new Headers(init.headers);
                headers.set('Authorization', `Bearer ${access.accessToken}`);

                return fetchWithDaybreak(url, { ...init, headers, body: JSON.stringify(payload), redirect: 'error' });
            },
        }).responses(modelId);

        const reasoningOverride = this.reasoningOverride;

        return {
            specificationVersion: model.specificationVersion,
            modelId: model.modelId,
            provider: model.provider,
            supportedUrls: model.supportedUrls,
            async doGenerate(): Promise<never> {
                throw new Error('ChatGPT plan usage supports streaming requests only.');
            },
            doStream(options: Parameters<typeof model.doStream>[0]) {
                const providerOptions: Partial<NonNullable<typeof options.providerOptions>> | undefined =
                    options.providerOptions;
                const openai = providerOptions?.openai;
                // The SDK requests a summary automatically only when an effort is supplied.
                const catalogId = `${PROVIDER}/${modelId}`;
                const requestSummary =
                    openai?.reasoningEffort === undefined &&
                    Boolean(reasoningEfforts(catalogId, reasoningOverride?.(catalogId))?.length);
                const {
                    maxOutputTokens: _maxOutputTokens,
                    temperature: _temperature,
                    topP: _topP,
                    ...streamOptions
                } = options;
                const affinity = providerOptions?.htp?.chatGptSessionId;

                if (typeof affinity === 'string' && /^[a-f0-9]{64}$/u.test(affinity)) {
                    // Avoid duplicate case variants when the caller already supplied this header.
                    streamOptions.headers = {
                        ...Object.fromEntries(
                            Object.entries(streamOptions.headers ?? {}).filter(
                                ([name]) => name.toLowerCase() !== 'session-id',
                            ),
                        ),
                        'session-id': affinity,
                    };
                }

                const tools = options.tools?.map((tool) => {
                    if (tool.type !== 'function') {
                        return tool;
                    }

                    return {
                        ...tool,
                        providerOptions: {
                            ...tool.providerOptions,
                            openai: {
                                ...tool.providerOptions?.openai,
                                namespace: { name: 'local_tools', description: 'Tools executed by Harness the Power.' },
                            },
                        },
                    };
                });

                return model.doStream({
                    ...daybreakCallOptions(streamOptions),
                    tools,
                    providerOptions: {
                        ...options.providerOptions,
                        openai: {
                            ...(requestSummary ? { reasoningSummary: 'auto' } : {}),
                            ...openai,
                            store: false,
                            systemMessageMode: 'developer',
                            previousResponseId: null,
                        },
                    },
                });
            },
        };
    }
}
