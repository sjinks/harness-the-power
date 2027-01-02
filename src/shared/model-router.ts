/** The requested selection is distinct from the concrete model used for execution. */
export type ModelSelection = { kind: 'model'; modelId: string } | { kind: 'router'; routerId: string };

export interface ModelRouterRoute {
    name: string;
    /** Concrete model IDs in preference order. */
    models: string[];
    effort?: string;
    when?: string;
    examples?: string[];
    /** Instructions for the executing agent, not the classifier. */
    guidance?: string;
}

/** Legacy spellings remain valid; mid-turn is reserved and behaves like fixed. */
export type ModelRouterSwitching = boolean | 'fixed' | 'first-turn' | 'auto' | 'mid-turn';

export function automaticModelRouting(switching: ModelRouterSwitching): boolean {
    return switching === true || switching === 'auto';
}

export interface ModelRouterDefinition {
    id: string;
    displayName: string;
    description?: string;
    path: string;
    relativePath: string;
    switching: ModelRouterSwitching;
    /** Policy for the classifier, not the executing agent. */
    guidance?: string;
    routes: ModelRouterRoute[];
}

export interface ModelRouterDiagnostic {
    path: string;
    routerId?: string;
    routeName?: string;
    modelId?: string;
    message: string;
}

export type ModelRouterFallbackReason =
    | 'no-match'
    | 'refusal'
    | 'timeout'
    | 'invalid-response'
    | 'provider-error'
    | 'model-unavailable'
    | 'classifier-unavailable'
    | 'history-unavailable'
    | 'context-limit';

export interface RouterClassifierUsage {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens: number;
}

export interface ModelRouterDecision {
    routerId: string;
    routerName: string;
    routeName: string;
    modelId: string;
    effort?: string;
    guidance?: string;
    fallbackReason?: ModelRouterFallbackReason;
    diagnostics: ModelRouterDiagnostic[];
    classification?: {
        modelId: string;
        durationMs: number;
        usage?: RouterClassifierUsage;
    };
}

/** Verified choice-capable decision models, rather than the ordinary language-model catalog.
 * https://ai-sdk.dev/providers/ai-sdk-providers/openai#decision-models
 */
export const ROUTER_CLASSIFIER_MODELS = [
    { id: 'typesafe-ai/jev-latest', displayName: 'Jev', provider: 'typesafe-ai' },
    { id: 'openai/gpt-6-luna', displayName: 'GPT-6 Luna', provider: 'openai' },
    { id: 'anthropic/claude-haiku-4-5-20251001', displayName: 'Claude Haiku 4.5', provider: 'anthropic' },
    { id: 'google/gemini-decision-1', displayName: 'Gemini Decision 1', provider: 'google' },
] as const;
