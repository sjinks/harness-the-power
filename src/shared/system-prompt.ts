export const TOOL_GUIDANCE_SECTIONS = {
    delegation: 'Delegation guidance',
    explorer: 'Explorer guidance',
} as const;

export const SYSTEM_PROMPT_SECTIONS = {
    progress: 'Progress guidance',
    toolEfficiency: 'Tool efficiency',
    instructions: 'Always-on instructions',
    routeGuidance: 'Model router guidance',
    toolGuidance: 'Tool guidance',
    sessionContext: 'Session context',
    ...TOOL_GUIDANCE_SECTIONS,
} as const;

export type SystemPromptSection = keyof typeof SYSTEM_PROMPT_SECTIONS;
export type SystemPromptSectionText = Partial<Record<SystemPromptSection, string>>;

export interface PersonalityInfo {
    id: string;
    name: string;
    description: string;
    path: string;
    relativePath: string;
    scope: 'user' | 'workspace';
}
