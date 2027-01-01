import type { ModelRouterDecision, ModelSelection } from '../../shared/model-router.js';

export const MODEL_SELECTION = 'htpModelSelection';
export const ROUTER_SNAPSHOT = 'htpRouterSnapshot';
export const ROUTER_DECISION = 'htpRouterDecision';
export const ROUTER_TURNS = 'htpRouterTurns';

export interface RoutedTurn {
    messageId: string;
    decision: ModelRouterDecision;
}

export function selectionValue(value: unknown): ModelSelection | undefined {
    if (!value || typeof value !== 'object') {
        return undefined;
    }

    const candidate = value as Partial<ModelSelection>;

    if (candidate.kind === 'model' && typeof candidate.modelId === 'string' && candidate.modelId.trim()) {
        return { kind: 'model', modelId: candidate.modelId };
    }

    if (candidate.kind === 'router' && typeof candidate.routerId === 'string' && candidate.routerId.trim()) {
        return { kind: 'router', routerId: candidate.routerId };
    }

    return undefined;
}

export function routerDecision(value: unknown): ModelRouterDecision | undefined {
    if (!value || typeof value !== 'object') {
        return undefined;
    }

    const decision = value as ModelRouterDecision;

    return typeof decision.routerId === 'string' &&
        typeof decision.routeName === 'string' &&
        typeof decision.modelId === 'string'
        ? decision
        : undefined;
}

export function routedTurnValues(value: unknown): RoutedTurn[] {
    if (!Array.isArray(value)) {
        return [];
    }

    return (value as unknown[]).flatMap((entry) => {
        if (!entry || typeof entry !== 'object') {
            return [];
        }

        const { messageId, decision: stored } = entry as Partial<RoutedTurn>;
        const decision = routerDecision(stored);

        return typeof messageId === 'string' && decision ? [{ messageId, decision }] : [];
    });
}
