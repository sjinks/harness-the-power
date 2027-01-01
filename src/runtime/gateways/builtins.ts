import type { MastraModelGatewayInterface, ProviderConfig } from '@mastra/core/llm';
import type { ChatGptAccess } from '../../shared/chatgpt.js';
import { OllamaGateway } from '../models.js';
import { ScriptedMockGateway } from '../mock-model.js';
import { ChatGptGateway } from './chatgpt.js';
import { ProviderApiKeyGateway } from './provider-api-keys.js';
import { type BuiltinPlugin, type BuiltinPluginId, collectModelGateways } from '../plugins/registry.js';
import { createVireonixPlugin } from '../plugins/vireonix.js';

interface GatewayOptions {
    chatGptAccess?: () => Promise<ChatGptAccess | undefined>;
    providerApiKey?: (provider: string) => string | undefined;
    reasoningOverride: (id: string) => string[] | undefined;
    mockModel: boolean;
    testProviderCatalogEnabled: boolean;
}

function gatewayPlugin(id: BuiltinPluginId, gateway: MastraModelGatewayInterface): BuiltinPlugin {
    return { id, modelGateways: [gateway] };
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
    const plugins = [
        gatewayPlugin('htp.ollama', ollama),
        ...(testProviderCatalogEnabled ? [] : [createVireonixPlugin()]),
        gatewayPlugin(
            'htp.models-dev',
            new ProviderApiKeyGateway(providerApiKey ?? (() => undefined), testProviderCatalog),
        ),
        ...(chatGpt ? [gatewayPlugin('htp.chatgpt', chatGpt)] : []),
        ...(mockModel ? [gatewayPlugin('htp.mock', new ScriptedMockGateway())] : []),
    ];

    return { ollama, chatGpt, gateways: collectModelGateways(plugins) };
}
