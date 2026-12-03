export interface TokenBreakdown {
    promptTokens?: number;
    completionTokens?: number;
    cachedInputTokens?: number;
    totalTokens?: number;
}

export interface SubagentUsage {
    name: string;
    usage: TokenBreakdown;
    children: SubagentUsage[];
}
