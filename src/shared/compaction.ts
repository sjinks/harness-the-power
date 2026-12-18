export const DEFAULT_COMPACTION_CONTEXT_TOKENS = 32_768;
/** Initial value when the user opts into an earlier custom working budget. */
export const DEFAULT_CUSTOM_WORKING_CONTEXT_TOKENS = 60_000;
export const DEFAULT_COMPACTION_THRESHOLD_PERCENT = 80;
export const MIN_COMPACTION_CONTEXT_TOKENS = 1_024;
export const MAX_COMPACTION_CONTEXT_TOKENS = 10_000_000;

export type CompactionStrategy = 'observational' | 'pi' | 'codex';
export type ObserveAttachments = 'sdk-default' | 'auto' | boolean;
/** MastraCode's thresholds count tokens, rather than numbers of messages. */
export const DEFAULT_OBSERVATION_MESSAGE_TOKENS = 30_000;
export const DEFAULT_REFLECTION_OBSERVATION_TOKENS = 40_000;
export const DEFAULT_PI_RESERVE_TOKENS = 16_384;
export const DEFAULT_PI_KEEP_RECENT_TOKENS = 20_000;
export const DEFAULT_CODEX_KEEP_USER_TOKENS = 20_000;
export const CODEX_CONTEXT_PERCENT = 90;
