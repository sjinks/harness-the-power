const BLUE_MODELS = new Set(['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-6-sol', 'gpt-6-luna']);

export function supportsDaybreakBlue(modelId: string | undefined): boolean {
    const [provider, model, ...suffix] = modelId?.split('/') ?? [];
    return suffix.length === 0 && (provider === 'openai' || provider === 'chatgpt') && BLUE_MODELS.has(model);
}
