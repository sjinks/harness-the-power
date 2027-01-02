import type { MastraDBMessage } from '@mastra/core/agent';
import type { ModelRouterDecision } from '../../shared/model-router.js';
import { FILE_CONTEXT_NOTICE } from '../prompts/guidance.js';
import type { RoutedTurn } from './router-metadata.js';

export interface RouterHistoryEntry {
    request: string;
    route: string;
}

const HISTORY_LIMIT = 6;
const REQUEST_LIMIT = 800;

/** Classification never needs the separately embedded workspace/attachment snapshot. */
export function routerPromptText(content: string): string {
    const index = content.indexOf(`\n\n## Selected file context\n\n${FILE_CONTEXT_NOTICE}\n\n`);

    return index < 0 ? content : content.slice(0, index);
}

/**
 * Only include bounded user text paired with an actual routed response in this thread.
 * No assistant text, tool outputs, reasoning, system prompts, attachment contents or other threads.
 */
export function routerHistory(
    messages: MastraDBMessage[],
    turns: RoutedTurn[],
    current: ModelRouterDecision,
    threadId: string,
    resourceId: string,
): RouterHistoryEntry[] {
    const routeForMessage = new Map(
        turns
            .filter(({ decision }) => decision.routerId === current.routerId)
            .map(({ messageId, decision }) => [messageId, decision.routeName]),
    );
    const history: RouterHistoryEntry[] = [];
    let request: string | undefined;
    let routed: RouterHistoryEntry | undefined;

    for (const message of messages) {
        if (message.threadId !== threadId || (message.resourceId && message.resourceId !== resourceId)) {
            continue;
        }

        const signal = message.content.metadata?.signal;

        if (
            message.role === 'user' ||
            (typeof signal === 'object' && signal !== null && 'type' in signal && signal.type === 'user')
        ) {
            const text = message.content.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');

            if (text.trimStart().startsWith('<system-reminder') || !text.trim()) {
                continue;
            }

            request = routerPromptText(text).slice(0, REQUEST_LIMIT);
            routed = undefined;
        } else if (message.role === 'assistant' && request) {
            const route = routeForMessage.get(message.id);

            if (route && !routed) {
                routed = { request, route };
                history.push(routed);
            }
        }
    }

    return history.slice(-HISTORY_LIMIT);
}
