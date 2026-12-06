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

export interface ModelRouterDefinition {
    id: string;
    displayName: string;
    description?: string;
    path: string;
    relativePath: string;
    switching: 'fixed';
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
    'no-match' | 'refusal' | 'timeout' | 'invalid-response' | 'provider-error' | 'model-unavailable';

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
    { id: 'openai/gpt-6-luna', displayName: 'GPT-6 Luna', provider: 'openai' },
] as const;
