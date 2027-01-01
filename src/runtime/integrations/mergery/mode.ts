import type { AgentControllerMode } from '@mastra/core/agent-controller';
import { RouteError } from '../../util.js';
import { isMergeryModeId } from '../../../shared/mergery.js';

/** Resolve only a mode actually available in the selected workspace. */
export function requireMergeryMode(modes: readonly AgentControllerMode[], modeId: string): AgentControllerMode {
    const mode = modes.find(({ id }) => id === modeId);

    if (!isMergeryModeId(modeId) || !mode || (modeId.startsWith('agent:') && mode.metadata?.kind !== 'custom-agent')) {
        throw new RouteError('The configured Mergery agent mode is unavailable.', 400);
    }

    return mode;
}
