import type { Customizations, ToolModeInfo } from '../../../shared/protocol';

export type Section =
    'instructions' | 'skills' | 'agents' | 'personalities' | 'routers' | 'mcp' | 'lsp' | 'hooks' | 'tools';

export type Scope = 'user' | 'workspace' | 'builtin';

interface ScopedName {
    scope: Scope;
    name: string;
}

export function compareNames(left: { name: string }, right: { name: string }): number {
    return left.name.localeCompare(right.name);
}

export function sortByScopeAndName<T extends ScopedName>(items: readonly T[], scopes: readonly Scope[]): T[] {
    return items.toSorted(
        (left, right) => scopes.indexOf(left.scope) - scopes.indexOf(right.scope) || compareNames(left, right),
    );
}

/** The mode the tab opens on: the one new sessions start in, else the first there is. */
export function defaultMode(modes: ToolModeInfo[]): ToolModeInfo | undefined {
    return modes.find((mode) => mode.isDefault) ?? modes[0];
}

export const SECTIONS: { id: Section; label: string; count: (view: Customizations) => number }[] = [
    { id: 'instructions', label: 'Instructions', count: (view) => view.instructions.length },
    {
        id: 'skills',
        label: 'Skills',
        count: (view) =>
            view.mcpServers.reduce((total, server) => total + (server.skills?.length ?? 0), view.skills.length),
    },
    { id: 'agents', label: 'Agents', count: (view) => view.agents.length },
    { id: 'personalities', label: 'Personalities', count: (view) => view.personalities.length },
    { id: 'routers', label: 'Model Routers', count: (view) => view.modelRouters.length },
    { id: 'mcp', label: 'MCP servers', count: (view) => view.mcpServers.length },
    { id: 'lsp', label: 'Language servers', count: (view) => view.lspServers.length },
    { id: 'hooks', label: 'Hooks', count: (view) => view.hooks.length },
    {
        id: 'tools',
        label: 'Tools',
        count: (view) => (view.toolListing.ok ? (defaultMode(view.toolListing.modes)?.tools.length ?? 0) : 0),
    },
];
