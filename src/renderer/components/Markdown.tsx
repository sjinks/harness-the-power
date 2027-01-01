import { type MouseEvent, memo, useDeferredValue, useMemo } from 'react';
import { renderMarkdown } from '../lib/markdown';

interface MarkdownProps {
    text: string;
}

async function copyCode({ target }: MouseEvent<HTMLDivElement>): Promise<void> {
    const button = target instanceof Element ? target.closest('.md-code__bar > button.md-code__copy') : null;

    if (!button) {
        return;
    }

    const text = button.parentElement?.nextElementSibling?.querySelector(':scope > code')?.textContent;

    if (typeof text !== 'string') {
        return;
    }

    try {
        await (window.htp ? window.htp.copyText(text) : navigator.clipboard.writeText(text));
        button.textContent = 'Copied';
    } catch {
        button.textContent = 'Copy failed';
    }
}

/**
 * Renders assistant Markdown. The deferred value keeps long streaming replies from blocking typing and scrolling:
 * React renders the previous HTML first and commits the new one when it is ready.
 */
export const Markdown = memo(function Markdown({ text }: MarkdownProps): React.ReactNode {
    const deferred = useDeferredValue(text);
    const html = useMemo(() => renderMarkdown(deferred), [deferred]);

    return (
        <div
            className="htp-md"
            dangerouslySetInnerHTML={{ __html: html }}
            onClick={(event) => {
                void copyCode(event);
            }}
        />
    );
});
