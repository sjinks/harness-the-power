import type { MastraDBMessage } from '@mastra/core/agent';
import type { ModelRouterDecision } from '../../shared/model-router.js';
import {
    CONTINUATION_PROMPT,
    FILE_CONTEXT_NOTICE,
    GOAL_CONTINUATION_PROMPT,
    MERGERY_BACKGROUND_AUTHOR_ID,
    MERGERY_BACKGROUND_PREFIX,
    MERGERY_BACKGROUND_SUFFIX,
} from '../prompts/guidance.js';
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

/** Recognize the structured host author; older stored continuations have only the exact generated text. */
function syntheticContinuation(text: string, signal: unknown): boolean {
    if (typeof signal === 'object' && signal !== null && 'author' in signal) {
        const { author } = signal;

        if (
            typeof author === 'object' &&
            author !== null &&
            'id' in author &&
            author.id === MERGERY_BACKGROUND_AUTHOR_ID
        ) {
            return true;
        }
    }

    if (text === CONTINUATION_PROMPT || text === GOAL_CONTINUATION_PROMPT) {
        return true;
    }

    if (!text.startsWith(MERGERY_BACKGROUND_PREFIX) || !text.endsWith(MERGERY_BACKGROUND_SUFFIX)) {
        return false;
    }

    try {
        const exits: unknown = JSON.parse(
            text.slice(MERGERY_BACKGROUND_PREFIX.length, -MERGERY_BACKGROUND_SUFFIX.length),
        );

        return (
            Array.isArray(exits) &&
            exits.every(
                (entry: unknown) =>
                    typeof entry === 'object' &&
                    entry !== null &&
                    Object.keys(entry).length === 2 &&
                    'process' in entry &&
                    typeof entry.process === 'string' &&
                    /^[a-zA-Z0-9._-]+$/u.test(entry.process) &&
                    'exitCode' in entry &&
                    typeof entry.exitCode === 'number' &&
                    Number.isInteger(entry.exitCode),
            )
        );
    } catch {
        return false;
    }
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

            if (syntheticContinuation(text, signal)) {
                request = undefined;
                routed = undefined;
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
