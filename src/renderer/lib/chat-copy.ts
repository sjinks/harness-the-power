import DOMPurify from 'dompurify';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import { fileLinkLocation } from '../../shared/file-links';

const markdown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
markdown.use(gfm);

function selectedHtml(range: Range, transcript: HTMLElement): string {
    const container = transcript.ownerDocument.createElement('div');
    let selected: Node = range.cloneContents();
    const common = range.commonAncestorContainer;
    // A range entirely inside a link, emphasis, or code block omits its enclosing markup.
    for (
        let parent = common instanceof Element ? common : common.parentElement;
        parent && parent !== transcript && !parent.classList.contains('htp-md');
        parent = parent.parentElement
    ) {
        const wrapper = parent.cloneNode(false);
        wrapper.appendChild(selected);
        selected = wrapper;
    }
    container.appendChild(selected);
    container
        .querySelectorAll('button, .md-code__bar, .htp-msg__avatar, .htp-msg__time, .htp-msg__meta, [hidden]')
        .forEach((element) => element.remove());
    for (const link of container.querySelectorAll('a[href]')) {
        const location = fileLinkLocation(link.getAttribute('href') ?? '');
        if (location !== undefined) {
            link.setAttribute('href', location);
        }
    }
    return DOMPurify.sanitize(container.innerHTML, {
        USE_PROFILES: { html: true },
        FORBID_ATTR: ['style', 'id'],
        FORBID_TAGS: ['style'],
        ALLOW_DATA_ATTR: false,
    });
}

/** Rich paste targets use HTML. Plain-text targets receive the equivalent Markdown. */
export function installChatCopy(transcript: HTMLElement): () => void {
    const document = transcript.ownerDocument;
    const copy = (event: ClipboardEvent): void => {
        if (event.defaultPrevented || !event.clipboardData) {
            return;
        }
        if (event.target instanceof Element && event.target.closest('input, textarea, [contenteditable]')) {
            return;
        }
        const selection = document.getSelection();
        if (!selection?.toString().trim() || selection.rangeCount !== 1) {
            return;
        }
        const range = selection.getRangeAt(0);
        if (!transcript.contains(range.startContainer) || !transcript.contains(range.endContainer)) {
            return;
        }
        const html = selectedHtml(range, transcript);
        const text = markdown.turndown(html);
        if (!text.trim()) {
            return;
        }
        event.clipboardData.setData('text/plain', text);
        event.clipboardData.setData('text/html', html);
        event.preventDefault();
    };
    document.addEventListener('copy', copy);
    return () => document.removeEventListener('copy', copy);
}
