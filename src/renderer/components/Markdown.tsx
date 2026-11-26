import { memo, useDeferredValue, useMemo } from 'react';
import { renderMarkdown } from '../lib/markdown';

interface MarkdownProps {
    text: string;
}

/**
 * Renders assistant Markdown. The deferred value keeps long streaming replies from blocking typing and scrolling:
 * React renders the previous HTML first and commits the new one when it is ready.
 */
export const Markdown = memo(function Markdown({ text }: MarkdownProps): React.ReactNode {
    const deferred = useDeferredValue(text);
    const html = useMemo(() => renderMarkdown(deferred), [deferred]);
    return <div className="htp-md" dangerouslySetInnerHTML={{ __html: html }} />;
});
