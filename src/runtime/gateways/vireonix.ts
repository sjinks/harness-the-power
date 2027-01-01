import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { GatewayLanguageModel, MastraModelGatewayInterface, ProviderConfig } from '@mastra/core/llm';
import type { ReadableStreamDefaultReader } from 'node:stream/web';
import { z } from 'zod';

export const VIREONIX_PROVIDER_ID = 'vireonix';

const CACHE_TTL_MS = 15_000;
const PROBE_TIMEOUT_MS = 1_500;

const modelSchema = z.object({
    object: z.literal('list'),
    data: z
        .object({
            id: z.string(),
            object: z.string(),
        })
        .array(),
});

function isVireonixPayload(payload: unknown): boolean {
    return (
        typeof payload === 'object' &&
        payload !== null &&
        'vireonix' in payload &&
        !('choices' in payload) &&
        !('error' in payload)
    );
}

const encoder = new TextEncoder();

function processFrame(frame: string, controller: ReadableStreamDefaultController<Uint8Array>): boolean {
    const line = frame.split(/\r?\n/u).find((line) => line.startsWith('data:'));

    if (line) {
        const data = line.slice('data:'.length).trim();

        if (data !== '[DONE]') {
            try {
                const payload: unknown = JSON.parse(data);

                if (isVireonixPayload(payload)) {
                    return false;
                }
            } catch {
                // Pass the original event through.
            }
        }
    }

    controller.enqueue(encoder.encode(`${frame}\n\n`));

    return true;
}

export async function vireonixFetch(
    url: string | URL | Request,
    init?: Parameters<typeof fetch>[1],
): Promise<Response> {
    const response = await fetch(url, init);

    if (!response.body) {
        return response;
    }

    const reader: ReadableStreamDefaultReader<unknown> = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const stream = new ReadableStream<Uint8Array>({
        async pull(controller): Promise<void> {
            let emitted = false;

            while (!emitted) {
                const { done, value } = await reader.read();

                if (done) {
                    buffer += decoder.decode();

                    if (buffer) {
                        processFrame(buffer, controller);
                        buffer = '';
                    }

                    controller.close();

                    return;
                }

                if (!(value instanceof Uint8Array)) {
                    throw new TypeError('Expected a Uint8Array chunk from the Vireonix response body');
                }

                buffer += decoder.decode(value, { stream: true });

                const frames = buffer.split(/\r?\n\r?\n/u);
                buffer = frames.pop() ?? '';

                emitted = false;

                for (const frame of frames) {
                    emitted = processFrame(frame, controller) || emitted;
                }
            }
        },

        cancel(reason): Promise<void> {
            return reader.cancel(reason);
        },
    });

    const headers = new Headers(response.headers);
    headers.delete('content-length');

    return new Response(stream, {
        status: response.status,
        statusText: response.statusText,
        headers,
    });
}

export class VireonixGateway implements MastraModelGatewayInterface {
    public readonly id = VIREONIX_PROVIDER_ID;
    public readonly name = 'Vireonix';
    #cache: { at: number; models: string[] } | undefined;

    public async listModels(): Promise<{ models: string[] }> {
        if (this.#cache && Date.now() - this.#cache.at < CACHE_TTL_MS) {
            return { models: [...this.#cache.models] };
        }

        try {
            const response = await fetch(`https://vireonix.ai/v1/models`, {
                signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
            });

            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }

            const json = await response.json();
            const parsed = modelSchema.parse(json);
            const models = parsed.data
                .filter((model) => model.object === 'model')
                .map((model) => model.id)
                .sort((a, b) => Number(a > b) - Number(a < b));

            this.#cache = { at: Date.now(), models };
        } catch {
            this.#cache = { at: Date.now(), models: [] };
        }

        return { models: [...this.#cache.models] };
    }

    public invalidate(): void {
        this.#cache = undefined;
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
            [VIREONIX_PROVIDER_ID]: {
                apiKeyEnvVar: '',
                name: 'Vireonix',
                gateway: this.id,
                models,
            },
        };
    }

    public buildUrl(): string {
        return `https://vireonix.ai/v1`;
    }

    public async getApiKey(): Promise<string> {
        return this.id;
    }

    /** The gateway needs no credential. The SDK uses this local marker to resolve model auth and cache instances. */
    public resolveAuth(): Promise<{ apiKey: string; source: 'gateway' }> {
        return Promise.resolve({ apiKey: this.id, source: 'gateway' });
    }

    public async resolveLanguageModel(args: {
        modelId: string;
        providerId: string;
        apiKey: string;
        headers?: Record<string, string>;
    }): Promise<GatewayLanguageModel> {
        return createOpenAICompatible({
            name: 'vireonix',
            baseURL: 'https://vireonix.ai/v1',
            headers: args.headers,
            fetch: vireonixFetch,
        }).chatModel(args.modelId);
    }

    public serializeForSpan(): { id: string; name: string } {
        return { id: this.id, name: this.name };
    }
}
