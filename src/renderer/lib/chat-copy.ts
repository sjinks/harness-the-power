import DOMPurify from 'dompurify';
import { fileLinkLocation, parseFileLink } from '../../shared/file-links';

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
    const sanitized = DOMPurify.sanitize(container.innerHTML, {
        RETURN_DOM_FRAGMENT: true,
        USE_PROFILES: { html: true },
        FORBID_ATTR: ['style', 'id'],
        FORBID_TAGS: ['style'],
        ALLOW_DATA_ATTR: false,
    });

    if (!sanitized) {
        return '';
    }

    container.replaceChildren(sanitized);

    // Restore only validated transcript file links. Keep the default URI policy for all other attributes.
    for (const link of container.querySelectorAll('a[href^="#htp-file="]')) {
        const location = fileLinkLocation(link.getAttribute('href') ?? '');

        if (location && parseFileLink(location)) {
            link.setAttribute('href', location);
        } else {
            link.removeAttribute('href');
        }
    }

    return container.innerHTML;
}

/** Preserve the browser’s selected text for plain-text paste targets. */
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

        if (selection?.rangeCount !== 1) {
            return;
        }

        const range = selection.getRangeAt(0);

        if (!transcript.contains(range.startContainer) || !transcript.contains(range.endContainer)) {
            return;
        }

        const text = selection.toString();

        if (!text.trim()) {
            return;
        }

        const html = selectedHtml(range, transcript);
        event.clipboardData.setData('text/plain', text);

        if (html) {
            event.clipboardData.setData('text/html', html);
        }

        event.preventDefault();
    };

    document.addEventListener('copy', copy);

    return () => document.removeEventListener('copy', copy);
}
