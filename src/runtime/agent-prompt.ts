import { DEFAULT_SYSTEM_PROMPT } from '../shared/default-system-prompt.js';

interface AgentPromptContext {
    systemPrompt: string | null;
    instructions?: string;
    toolGuidance: readonly string[];
    gitCoAuthor: string;
}

export function buildAgentPrompt(context: AgentPromptContext): string {
    // Keep the common prompt and instruction files ahead of session-specific values for prefix caching.
    return [
        context.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
        context.instructions,
        ['## Tool guidance', ...context.toolGuidance].join('\n'),
        `## Session context\nPlatform: ${process.platform}`,
        context.gitCoAuthor && `Include \`Co-Authored-By: ${context.gitCoAuthor}\` in commits you create.`,
    ]
        .filter(Boolean)
        .join('\n\n');
}
