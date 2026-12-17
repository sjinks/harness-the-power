export interface TokenBreakdown {
    promptTokens?: number;
    completionTokens?: number;
    cachedInputTokens?: number;
    totalTokens?: number;
}

export interface SubagentUsage {
    name: string;
    modelId?: string;
    usage: TokenBreakdown;
    children: SubagentUsage[];
}
