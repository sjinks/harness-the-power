import type { RequestContext } from '@mastra/core/request-context';
import { FORKED_SUBAGENT } from './subagent-depth.js';

export const DISABLED_REQUEST_TOOLS = 'htpDisabledRequestTools';

export function disabledRequestTools(context?: RequestContext): readonly string[] | undefined {
    const disabled = context?.get(DISABLED_REQUEST_TOOLS);

    return Array.isArray(disabled) && !context?.get(FORKED_SUBAGENT) ? disabled : undefined;
}
