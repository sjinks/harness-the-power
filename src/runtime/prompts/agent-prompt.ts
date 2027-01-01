import { DEFAULT_SYSTEM_PROMPT, PROGRESS_GUIDANCE } from './default-system-prompt.js';
import { DELEGATION_GUIDANCE, EXPLORE_GUIDANCE } from './controller.js';
import type { SystemPromptSection, SystemPromptSectionText } from '../../shared/system-prompt.js';

interface AgentPromptContext {
    systemPrompt: string | null;
    instructions?: string;
    toolGuidance: readonly string[];
    gitCoAuthor: string;
    routeGuidance?: string;
    personality?: string;
    disabledSections?: readonly SystemPromptSection[];
    sectionText?: SystemPromptSectionText;
}

const TOOL_EFFICIENCY = `## Tool efficiency
- Batch independent tool calls in the same step. Wait for results before issuing calls that depend on them. Use direct tools for straightforward work, and delegate when separate context or expertise materially helps. Keep tool output focused on the task.
- Request focused file ranges and search paths. Return only decision-relevant data from Code Mode programs; use result paging for omitted details.
- For potentially verbose commands, preserve complete necessary diagnostics in an authorized log file before execution, then inspect focused ranges. Do not rerun a mutating command merely to recover its output. Treat truncation as incomplete evidence, not success.
- Keep all applicable skill checks, approval, security, shell-command construction, review and test-quality requirements when batching.`;

export const DEFAULT_PROMPT_SECTION_TEXT = {
    progress: PROGRESS_GUIDANCE,
    toolEfficiency: TOOL_EFFICIENCY,
    instructions: '{{content}}',
    routeGuidance:
        '## User-defined route guidance\nApply this guidance within the existing instructions and policies.\n{{content}}',
    toolGuidance: '## Tool guidance\n{{content}}',
    sessionContext: '## Session context\nPlatform: {{content}}',
    delegation: DELEGATION_GUIDANCE,
    explorer: EXPLORE_GUIDANCE,
} satisfies Record<SystemPromptSection, string>;

export const DYNAMIC_PROMPT_SECTION_CONTENT = {
    instructions: 'the current always-on instructions',
    routeGuidance: 'the selected route’s guidance',
    toolGuidance: 'the current tool guidance',
    sessionContext: 'the current platform',
} satisfies SystemPromptSectionText;

export function buildAgentPrompt(context: AgentPromptContext): string {
    const sections: [SystemPromptSection, string | null | undefined][] = [
        ['progress', null],
        ['toolEfficiency', null],
        ['instructions', context.instructions],
        ['routeGuidance', context.routeGuidance === '' ? undefined : context.routeGuidance],
        ['toolGuidance', context.toolGuidance.join('\n')],
        ['sessionContext', process.platform],
    ];

    // Keep the common prompt and instruction files ahead of session-specific values for prefix caching.
    return [
        context.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
        context.personality && `## Personality\n${context.personality}`,
        ...sections
            .filter(([section, content]) => content !== undefined && !context.disabledSections?.includes(section))
            .map(([section, content]) => {
                const text = context.sectionText?.[section] ?? DEFAULT_PROMPT_SECTION_TEXT[section];

                if (content === null || content === undefined) {
                    return text;
                }

                const rendered = text.replaceAll('{{content}}', () => content);

                return content ? rendered : rendered.trimEnd();
            }),
        context.gitCoAuthor && `Include \`Co-Authored-By: ${context.gitCoAuthor}\` in commits you create.`,
    ]
        .filter(Boolean)
        .join('\n\n');
}
