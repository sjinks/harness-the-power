import { RequestContext } from '@mastra/core/request-context';

/**
 * Key of the request-context entry that lists the subagents started by this harness on the way down, outermost first.
 * A run inherits the list of the run that started it, so it is one link longer with every layer but the first.
 */
export const SUBAGENT_CHAIN = 'htpSubagentChain';
export const FORKED_SUBAGENT = 'htpForkedSubagent';

/**
 * How many subagent layers may run below the main conversation. An agent at the limit is given no `subagent` tool,
 * so it does the remaining work itself and returns. Three is what Claude Code allows.
 */
export const MAX_SUBAGENT_DEPTH = 3;

/** One link of the chain: the subagent that started another. */
export interface ChainLink {
    id: string;
    name: string;
}

/** The values of a request context: Mastra's own, or the plain copy some of its hooks hand around. */
function entriesOf(context: unknown): Record<string, unknown> {
    if (context instanceof RequestContext) {
        return Object.fromEntries(context.entries());
    }
    return typeof context === 'object' && context !== null ? (context as Record<string, unknown>) : {};
}

/** The subagents started on the way to a run, outermost first. Mastra starts the first itself, which leaves no link. */
export function subagentChain(context: unknown): ChainLink[] {
    const chain: unknown = entriesOf(context)[SUBAGENT_CHAIN];
    return Array.isArray(chain) ? (chain as ChainLink[]) : [];
}

/** The request context of a run that `starter` is about to start: the starter's, with the starter added to the chain. */
export function contextWithin(parent: RequestContext, starter: ChainLink): RequestContext {
    return new RequestContext([...parent.entries(), [SUBAGENT_CHAIN, [...subagentChain(parent), starter]]]);
}

/**
 * How many subagent layers deep a subagent's run is. The first subagent has an empty chain, so a run is one below
 * the chain that led to it. The main conversation is no subagent, and is never counted.
 */
export function subagentDepth(context: unknown): number {
    return subagentChain(context).length + 1;
}

/** True when a subagent at this depth may still start a subagent. */
export function mayDelegate(context: unknown): boolean {
    return subagentDepth(context) < MAX_SUBAGENT_DEPTH;
}
