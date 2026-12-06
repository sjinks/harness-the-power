export interface GoalEvidence {
    id: string;
    toolCallId: string;
    messageId?: string;
    toolName: string;
    runId?: string;
    outcome: 'returned' | 'reported_error';
    resultDigest: string;
    observedAt: number;
    laterMutationAttempt: boolean;
}

export interface GoalCriterion {
    id: string;
    content: string;
    status: 'pending' | 'in_progress' | 'completed';
    required: boolean;
    blocker?: string;
    note?: string;
    evidence: GoalEvidence[];
}

/** A bounded projection of the native task list, not an independent list of tasks. */
export interface GoalCheckpoint {
    goalKey: string;
    goalStatus: 'active' | 'paused' | 'done';
    updatedAt: number;
    criteria: GoalCriterion[];
    omittedCriteria: number;
    nextTaskId?: string;
    observations: GoalEvidence[];
}
