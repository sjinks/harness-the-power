import { getModelReasoningOptions } from '@mastra/core/llm';
import type { JSONValue } from '@mastra/core/stream';
import { z } from 'zod';
import { RouteError } from './util.js';

export const REASONING_SETTING = 'htpReasoning';
export const SUBAGENT_REASONING_EFFORT = 'htpSubagentReasoningEffort';
export const reasoningSelection = z.object({ modelId: z.string(), effort: z.string() });
export const subagentReasoningEffort = z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Reasoning setting supported by the selected model, such as low, high, enabled or disabled.');

// These SDKs validate the value locally before sending it to the provider.
const googleThinkingLevels = new Set(['minimal', 'low', 'medium', 'high']);
const deepseekReasoningLevels = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'enabled', 'disabled']);

function reasoningProvider(modelId: string) {
    const provider = modelId.split('/', 1)[0];

    switch (provider) {
        case 'chatgpt':
            return 'openai';
        case 'openai':
        case 'anthropic':
        case 'google':
        case 'openrouter':
        case 'deepseek':
        case 'zai':
        case 'zai-coding-plan':
        case 'zhipuai':
        case 'zhipuai-coding-plan':
            return provider;
        default:
            return undefined;
    }
}

export function reasoningEfforts(modelId: string, override?: string[]): string[] | undefined {
    const provider = reasoningProvider(modelId);

    if (!provider) {
        return undefined;
    }

    const catalogId = modelId.replace(/^chatgpt\//u, 'openai/');
    const options = getModelReasoningOptions(catalogId);
    const levels = override ?? options?.find((option) => option.type === 'effort')?.values;

    if (provider === 'google') {
        return levels?.filter((level) => googleThinkingLevels.has(level));
    }

    const supportedLevels =
        provider === 'deepseek' ? levels?.filter((level) => deepseekReasoningLevels.has(level)) : levels;

    if (
        override === undefined &&
        provider !== 'openai' &&
        provider !== 'anthropic' &&
        options?.some((option) => option.type === 'toggle')
    ) {
        return [...(supportedLevels ?? []), 'enabled', 'disabled'];
    }

    return supportedLevels;
}

export function validateEffort(modelId: string, effort: unknown, override?: string[]): asserts effort is string {
    const supported = reasoningEfforts(modelId, override);

    if (!supported) {
        throw new RouteError(
            `Reasoning settings are unknown for model ${modelId}. Call list_subagent_models to check known models and settings.`,
            400,
        );
    }

    if (typeof effort !== 'string' || !supported.includes(effort)) {
        throw new RouteError(
            `The selected model does not support that reasoning effort. Supported settings: ${supported.join(', ') || 'none'}`,
            400,
        );
    }
}

export function reasoningProviderOptions(
    modelId: string | undefined,
    value: unknown,
    override?: string[],
): Record<string, Record<string, JSONValue>> | undefined {
    const { data: selected } = reasoningSelection.safeParse(value);

    if (!selected || modelId !== selected.modelId || !reasoningEfforts(modelId, override)?.includes(selected.effort)) {
        return undefined;
    }

    const provider = reasoningProvider(modelId);
    const { effort } = selected;
    const toggle = effort === 'enabled' || effort === 'disabled';

    switch (provider) {
        case 'openai':
            return { openai: { reasoningEffort: effort } };
        case 'anthropic':
            return { anthropic: { effort } };
        case 'google':
            return { google: { thinkingConfig: { thinkingLevel: effort } } };
        case 'openrouter':
            return { openrouter: { reasoning: toggle ? { enabled: effort === 'enabled' } : { effort } } };
        case 'deepseek':
        case 'zai':
        case 'zai-coding-plan':
        case 'zhipuai':
        case 'zhipuai-coding-plan':
            return { [provider]: toggle ? { thinking: { type: effort } } : { reasoningEffort: effort } };
        default:
            return undefined;
    }
}
