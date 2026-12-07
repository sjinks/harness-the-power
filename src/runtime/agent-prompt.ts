import { DEFAULT_SYSTEM_PROMPT, PROGRESS_GUIDANCE } from '../shared/default-system-prompt.js';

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
        context.systemPrompt !== null && PROGRESS_GUIDANCE,
        `## Tool efficiency
- Batch independent reads and group coherent edits; combine related validation checks when their ordering and failure reporting permit it. Reuse established evidence and inspect unchanged files again only for a specific missing detail.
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
