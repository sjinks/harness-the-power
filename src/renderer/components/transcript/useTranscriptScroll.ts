import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { SessionViewState } from '../../hooks/useSession';
import { installChatCopy } from '../../lib/chat-copy';
import type { useTranscriptTimeline } from './useTranscriptTimeline';

/** Follow new content only when the reader was already following the latest message. */
export function useTranscriptScroll(
    timeline: ReturnType<typeof useTranscriptTimeline>['timeline'],
    status: SessionViewState['status'],
) {
    const transcript = useRef<HTMLDivElement>(null);
    const content = useRef<HTMLDivElement>(null);
    const lastScrollEnd = useRef(0);

    const syncScroll = useCallback((): void => {
        const viewport = transcript.current;

        if (!viewport || viewport.clientHeight === 0) {
            return;
        }

        const end = viewport.scrollHeight - viewport.clientHeight;
        // A scroll can reach the previous end before growth is observed or the scroll event is delivered.
        // When content shrinks, the browser can clamp that position to the new end.
        const reachableEnd = Math.min(lastScrollEnd.current, end);
        const scrollTop = viewport.scrollTop;
        const following = scrollTop >= reachableEnd - 2;
        lastScrollEnd.current = end;
        viewport.dataset.followingLatest = String(following);

        if (following && scrollTop !== end) {
            viewport.scrollTop = end;
        }
    }, []);

    // Apply after React commits, including when the opening indicator gives way to loaded history.
    useLayoutEffect(syncScroll, [syncScroll, timeline, status]);

    useEffect(() => {
        const inner = content.current;

        return inner ? installChatCopy(inner) : undefined;
    }, []);

    useLayoutEffect(() => {
        const viewport = transcript.current;
        const inner = content.current;

        if (!viewport || !inner) {
            return undefined;
        }

        // Catch layout changes that occur without a transcript update, such as font loading or resizing the pane.
        const observer = new ResizeObserver(syncScroll);
        observer.observe(viewport);
        observer.observe(inner);

        return () => observer.disconnect();
    }, [syncScroll]);

    return { transcript, content, syncScroll };
}
