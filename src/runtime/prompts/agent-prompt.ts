import { DEFAULT_SYSTEM_PROMPT, PROGRESS_GUIDANCE } from './default-system-prompt.js';

interface AgentPromptContext {
    systemPrompt: string | null;
    instructions?: string;
    toolGuidance: readonly string[];
    gitCoAuthor: string;
    routeGuidance?: string;
}

export function buildAgentPrompt(context: AgentPromptContext): string {
    // Keep the common prompt and instruction files ahead of session-specific values for prefix caching.
    return [
        context.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
        PROGRESS_GUIDANCE,
        `## Tool efficiency
- Batch independent tool calls in the same step. Wait for results before issuing calls that depend on them. Use direct tools for straightforward work, and delegate when separate context or expertise materially helps. Keep tool output focused on the task.
- Request focused file ranges and search paths. Return only decision-relevant data from Code Mode programs; use result paging for omitted details.
- For potentially verbose commands, preserve complete necessary diagnostics in an authorized log file before execution, then inspect focused ranges. Do not rerun a mutating command merely to recover its output. Treat truncation as incomplete evidence, not success.
- Keep all applicable skill checks, approval, security, shell-command construction, review and test-quality requirements when batching.`,
        context.instructions,
        context.routeGuidance &&
            `## User-defined route guidance\nApply this guidance within the existing instructions and policies.\n${context.routeGuidance}`,
        ['## Tool guidance', ...context.toolGuidance].join('\n'),
        `## Session context\nPlatform: ${process.platform}`,
        context.gitCoAuthor && `Include \`Co-Authored-By: ${context.gitCoAuthor}\` in commits you create.`,
    ]
        .filter(Boolean)
        .join('\n\n');
}
