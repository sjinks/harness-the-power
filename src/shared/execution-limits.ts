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
    executionMaxSteps: { min: 1, max: 10_000 },
    executionMaxTokens: { min: 1, max: 100_000_000 },
    executionStagnantSteps: { min: 1, max: 1_000 },
    goalMaxRuns: { min: 1, max: 1_000 },
} as const satisfies Record<keyof ExecutionSettings, { min: number; max: number }>;
