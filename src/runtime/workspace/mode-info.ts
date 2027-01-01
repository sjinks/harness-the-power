import type { ModeInfo } from '../../shared/protocol.js';
import { handoffTarget } from '../handoff.js';
import type { OpenWorkspace } from '../workspaces.js';

export function modeInfos(workspace: OpenWorkspace): ModeInfo[] {
    const { modes } = workspace.built;
    const agents = new Map(workspace.customizations.agents.map((agent) => [agent.path, agent]));

    return modes.map((mode) => ({
        id: mode.id,
        name: mode.name ?? mode.id,
        description: mode.description ?? '',
        isDefault: mode.metadata?.default === true,
        kind: mode.metadata?.kind === 'custom-agent' ? 'custom-agent' : 'builtin',
        path: typeof mode.metadata?.path === 'string' ? mode.metadata.path : undefined,
        argumentHint: typeof mode.metadata?.argumentHint === 'string' ? mode.metadata.argumentHint : undefined,
        modelId: mode.defaultModelId,
        handoffs:
            typeof mode.metadata?.path === 'string'
                ? agents.get(mode.metadata.path)?.handoffs?.flatMap(({ agent, ...handoff }) => {
                      const target = handoffTarget(modes, agent);

                      return target ? [{ ...handoff, modeId: target.id }] : [];
                  })
                : undefined,
    }));
}
