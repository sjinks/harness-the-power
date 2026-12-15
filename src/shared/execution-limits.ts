export interface ExecutionSettings {
    executionMaxSteps: number;
    executionMaxTokens: number;
    executionStagnantSteps: number;
    goalMaxRuns: number;
}

export const DEFAULT_EXECUTION_SETTINGS: Readonly<ExecutionSettings> = {
    executionMaxSteps: 120,
    executionMaxTokens: 500_000,
    executionStagnantSteps: 3,
    goalMaxRuns: 12,
};

export const EXECUTION_SETTING_RANGES = {
    executionMaxSteps: { min: 0, max: 10_000 },
    executionMaxTokens: { min: 0, max: 100_000_000 },
    executionStagnantSteps: { min: 0, max: 1_000 },
    goalMaxRuns: { min: 0, max: 1_000 },
} as const satisfies Record<keyof ExecutionSettings, { min: number; max: number }>;

// Mastra only persists positive goal budgets and compares runsUsed directly against them.
// Use its practical ceiling for an unlimited budget; keep 0 at the application boundary.
const UNLIMITED_GOAL_RUNS = Number.MAX_SAFE_INTEGER;

export function nativeGoalMaxRuns(limit: number, runsUsed?: number | null): number {
    return limit === 0 ? UNLIMITED_GOAL_RUNS : (runsUsed ?? 0) + limit;
}

export function goalMaxRunsFromNative(maxRuns: number): number {
    return maxRuns === UNLIMITED_GOAL_RUNS ? 0 : maxRuns;
}
