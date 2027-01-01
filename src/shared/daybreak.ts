import { daybreakBlueModels } from './daybreak-models.generated.js';

export function supportsDaybreakBlue(modelId: string | undefined): boolean {
    const [provider, model, ...suffix] = modelId?.split('/') ?? [];

    return suffix.length === 0 && (provider === 'openai' || provider === 'chatgpt') && daybreakBlueModels.has(model);
}
