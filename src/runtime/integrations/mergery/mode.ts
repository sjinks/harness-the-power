import type { AgentControllerMode } from '@mastra/core/agent-controller';
import { RouteError } from '../../util.js';
import { isMergeryModeId } from '../../../shared/mergery.js';
import type { OpenWorkspace } from '../../workspaces.js';

/** Resolve the current effective agent, without allowing a local agent to shadow a global selection. */
export function requireMergeryMode(
    workspace: OpenWorkspace,
    modeId: string,
    globalAgentOnly: boolean,
): AgentControllerMode {
    if (!globalAgentOnly && workspace.path && !workspace.trusted) {
        throw new RouteError('Trust the selected workspace before running Mergery assignments.', 403);
    }

    const mode = workspace.built.modes.find(({ id }) => id === modeId);
    const custom = modeId.startsWith('agent:');
    const agent = custom
        ? workspace.customizations.agents.find(
              ({ id, path, disabledByUser, userInvocable, scope }) =>
                  id === modeId &&
                  path === mode?.metadata?.path &&
                  !disabledByUser &&
                  userInvocable &&
                  (!globalAgentOnly || scope === 'user'),
          )
        : undefined;

    if (!isMergeryModeId(modeId) || !mode || (custom && (mode.metadata?.kind !== 'custom-agent' || !agent))) {
        throw new RouteError('The configured Mergery agent mode is unavailable.', 400);
    }

    return mode;
}
