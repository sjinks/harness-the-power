export const MEMORY_NOTE_LIMIT = 24;
export const MEMORY_VALUE_LIMIT = 500;
export const MEMORY_KEY_PATTERN = '^[a-z][a-z0-9\\-]{0,47}$';

export interface MemoryOwner {
    id: string;
    label: string;
}

export interface AgentMemoryView {
    notes: Record<string, string>;
}
