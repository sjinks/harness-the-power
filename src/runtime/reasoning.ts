import { getModelReasoningOptions } from '@mastra/core/llm';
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
    .describe('Reasoning effort supported by the selected model, such as low, medium or high.');

function reasoningProvider(modelId: string): 'openai' | 'anthropic' | undefined {
    const provider = modelId.split('/', 1)[0];
    if (provider === 'chatgpt' || provider === 'openai') {
        return 'openai';
    }
    return provider === 'anthropic' ? provider : undefined;
}

export function reasoningEfforts(modelId: string): string[] | undefined {
    if (!reasoningProvider(modelId)) {
        return undefined;
    }
    const catalogId = modelId.replace(/^chatgpt\//, 'openai/');
    return getModelReasoningOptions(catalogId)?.find((option) => option.type === 'effort')?.values;
}

export function validateEffort(modelId: string, effort: unknown): asserts effort is string {
    if (typeof effort !== 'string' || !reasoningEfforts(modelId)?.includes(effort)) {
        throw new RouteError('The selected model does not support that reasoning effort', 400);
    }
}

export function reasoningProviderOptions(
    modelId: string | undefined,
    value: unknown,
): Record<string, Record<string, string>> | undefined {
    const { data: selected } = reasoningSelection.safeParse(value);
    if (!selected || modelId !== selected.modelId || !reasoningEfforts(modelId)?.includes(selected.effort)) {
        return undefined;
    }
    return reasoningProvider(modelId) === 'openai'
        ? { openai: { reasoningEffort: selected.effort } }
        : { anthropic: { effort: selected.effort } };
}
