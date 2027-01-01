import { createHash, randomBytes } from 'node:crypto';
import { MASTRA_RESOURCE_ID_KEY, MASTRA_THREAD_ID_KEY, type RequestContext } from '@mastra/core/request-context';
import { FORKED_SUBAGENT } from './subagent-depth.js';

/** ChatGPT derives Responses cache affinity from session-id, independently of the JSON cache key. */
export function createChatGptAffinity() {
    const runs = new WeakMap<RequestContext, string>();

    return (modelId: string | undefined, context: RequestContext | undefined): string | undefined => {
        if (!modelId?.startsWith('chatgpt/') || !context) {
            return undefined;
        }

        const thread = context.get(MASTRA_THREAD_ID_KEY);
        const resource = context.get(MASTRA_RESOURCE_ID_KEY);

        if (
            !context.get(FORKED_SUBAGENT) &&
            typeof thread === 'string' &&
            thread &&
            typeof resource === 'string' &&
            resource
        ) {
            return createHash('sha256')
                .update(JSON.stringify(['htp-chatgpt', resource, thread]))
                .digest('hex');
        }

        // Fresh agents have no durable thread; forks may still carry their parent's reserved identity.
        let identity = runs.get(context);

        if (!identity) {
            identity = randomBytes(32).toString('hex');
            runs.set(context, identity);
        }

        return identity;
    };
}
