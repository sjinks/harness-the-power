import type { SubagentUsage, TokenBreakdown } from '../shared/token-usage.js';

export const SUBAGENT_USAGE = 'htp-subagent-usage';

export function subagentUsage(name: string): SubagentUsage {
    return { name, usage: {}, children: [] };
}

export function addModelUsage(target: TokenBreakdown, step: unknown): void {
    if (!step || typeof step !== 'object') {
        return;
    }

    const usage = step as Record<string, unknown>;
    const fields = {
        promptTokens: usage.inputTokens,
        completionTokens: usage.outputTokens,
        cachedInputTokens: usage.cachedInputTokens,
        totalTokens: usage.totalTokens,
    };

    for (const key of Object.keys(fields) as (keyof TokenBreakdown)[]) {
        const count = fields[key];

        if (typeof count === 'number' && Number.isFinite(count)) {
            target[key] = (target[key] ?? 0) + count;
        }
    }
}
