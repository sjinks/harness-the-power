import type { ProviderConfig } from '@mastra/core/llm';
import type { ChatGptAccess } from '../../shared/chatgpt.js';
import { OllamaGateway } from '../models.js';
import { ScriptedMockGateway } from '../mock-model.js';
import { ChatGptGateway } from './chatgpt.js';
import { ProviderApiKeyGateway } from './provider-api-keys.js';
import { VireonixGateway } from './vireonix.js';

interface GatewayOptions {
    chatGptAccess?: () => Promise<ChatGptAccess | undefined>;
    providerApiKey?: (provider: string) => string | undefined;
    reasoningOverride: (id: string) => string[] | undefined;
    mockModel: boolean;
    testProviderCatalogEnabled: boolean;
}

/** Built-in model adapters are selected once, without discovery or credential access. */
export function createBuiltinGateways({
    chatGptAccess,
    providerApiKey,
    reasoningOverride,
    mockModel,
    testProviderCatalogEnabled,
}: GatewayOptions) {
    const ollama = new OllamaGateway();
    const chatGpt =
        chatGptAccess && !testProviderCatalogEnabled ? new ChatGptGateway(chatGptAccess, reasoningOverride) : undefined;
    const testProviderCatalog: Record<string, ProviderConfig> | undefined = testProviderCatalogEnabled
        ? {
              openai: {
                  name: 'OpenAI',
                  url: 'https://api.openai.com/v1',
                  apiKeyEnvVar: 'OPENAI_API_KEY',
                  apiKeyHeader: 'Authorization',
                  models: ['gpt-5.1'],
                  gateway: 'models.dev',
              },
              deepseek: {
                  name: 'DeepSeek',
                  url: 'https://api.deepseek.com/v1',
                  apiKeyEnvVar: 'DEEPSEEK_API_KEY',
                  apiKeyHeader: 'Authorization',
                  models: ['deepseek-v4-pro'],
                  gateway: 'models.dev',
              },
          }
        : undefined;
    // The scripted model exists for deterministic tests and demos; it is never registered otherwise.
    const gateways = [
        ollama,
        ...(testProviderCatalogEnabled ? [] : [new VireonixGateway()]),
        new ProviderApiKeyGateway(providerApiKey ?? (() => undefined), testProviderCatalog),
        ...(chatGpt ? [chatGpt] : []),
        ...(mockModel ? [new ScriptedMockGateway()] : []),
    ];

    return { ollama, chatGpt, gateways };
}
