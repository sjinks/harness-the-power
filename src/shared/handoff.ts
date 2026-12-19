export const REQUEST_AGENT_HANDOFF = 'request_agent_handoff';

export interface HandoffOffer {
    message?: string;
    choices: {
        label: string;
        agentName: string;
        modeId: string;
        prompt: string;
        modelId?: string;
    }[];
}

export interface HandoffDecision {
    runId: string;
    /** Zero-based choice, or null to decline. */
    choice: number | null;
}
