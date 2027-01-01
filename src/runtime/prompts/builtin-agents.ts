import { readFileSync } from 'node:fs';
import { parseFrontmatter } from '../customizations/frontmatter.js';

type BuiltinAgentName = 'agent' | 'ask' | 'plan' | 'review' | 'explorer' | 'generic';

function loadBuiltinAgent(id: BuiltinAgentName): {
    name: string;
    description: string;
    instructions: string;
    tools?: string[];
} {
    const path = new URL(`./agents/${id}.agent.md`, import.meta.url);
    const { data, content, error } = parseFrontmatter(readFileSync(path, 'utf8'));

    if (
        error ||
        typeof data.name !== 'string' ||
        !data.name ||
        typeof data.description !== 'string' ||
        !data.description ||
        (id !== 'agent' && !content.trim()) ||
        (['ask', 'plan', 'review', 'explorer'].includes(id) &&
            (!Array.isArray(data.tools) ||
                !data.tools.every((tool: unknown) => typeof tool === 'string' && tool.length > 0)))
    ) {
        const details = error ? `: ${error}` : '';

        throw new Error(`Invalid built-in agent definition: ${id}${details}`);
    }

    return {
        name: data.name,
        description: data.description,
        instructions: content.trim(),
        tools: data.tools as string[] | undefined,
    };
}

export const BUILTIN_AGENTS = {
    agent: loadBuiltinAgent('agent'),
    ask: loadBuiltinAgent('ask'),
    plan: loadBuiltinAgent('plan'),
    review: loadBuiltinAgent('review'),
    explorer: loadBuiltinAgent('explorer'),
    generic: loadBuiltinAgent('generic'),
};
