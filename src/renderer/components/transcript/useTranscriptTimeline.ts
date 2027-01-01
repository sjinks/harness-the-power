import { useMemo } from 'react';
import { orderRunTimeline } from '../../../shared/run-status';
import type { SessionViewState } from '../../hooks/useSession';
import { delegationArgs } from './tool-presentation';

/** Combine stored and live messages, keeping delegated calls at their owning message. */
export function useTranscriptTimeline(view: SessionViewState) {
    const display = view.display;
    const liveIds = useMemo(() => new Set(view.liveMessages.map((message) => message.id)), [view.liveMessages]);
    const routedMessages = useMemo(
        () => new Map(view.routing.turns.map(({ messageId, decision }) => [messageId, decision])),
        [view.routing.turns],
    );
    const messages = useMemo(() => {
        // A message being streamed is not stored yet; once the run ends the reloaded history replaces it.
        return [...view.messages.filter((message) => !liveIds.has(message.id)), ...view.liveMessages];
    }, [view.messages, view.liveMessages, liveIds]);
    const delegationOwners = useMemo(() => {
        const owners = new Map<string, string>();

        for (const message of messages) {
            if (message.role !== 'assistant') {
                continue;
            }

            for (const part of message.content.parts) {
                if (
                    part.type === 'tool-invocation' &&
                    part.toolInvocation.toolCallId &&
                    delegationArgs(part.toolInvocation)
                ) {
                    owners.set(part.toolInvocation.toolCallId, message.id);
                }
            }
        }

        return owners;
    }, [messages]);
    const activeSubagents = display?.activeSubagents;
    const timeline = useMemo(() => {
        // Nested calls and calls whose tool message has not arrived yet have no inline card.
        const standalone = Object.entries(activeSubagents ?? {})
            .filter(([id]) => !delegationOwners.has(id))
            .map(([id, state]) => ({ kind: 'subagent' as const, at: state.startedAt ?? Infinity, id, state }));

        return orderRunTimeline(messages, view.runStatus?.stops ?? [], standalone);
    }, [messages, view.runStatus?.stops, activeSubagents, delegationOwners]);

    return { liveIds, routedMessages, messages, delegationOwners, activeSubagents, timeline };
}
