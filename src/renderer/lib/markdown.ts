import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import kotlin from 'highlight.js/lib/languages/kotlin';
import markdown from 'highlight.js/lib/languages/markdown';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import scss from 'highlight.js/lib/languages/scss';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import { marked } from 'marked';
import { fileLinkHref, parseFileLink } from '../../shared/file-links';

for (const language of [
    bash,
    css,
    diff,
    ini,
    java,
    javascript,
    json,
    kotlin,
    markdown,
    python,
    rust,
    scss,
    sql,
    typescript,
    xml,
    yaml,
]) {
    hljs.registerLanguage(language.name, language);
}

hljs.registerLanguage('dockerfile', dockerfile);

const ALIASES: Record<string, string> = {
    'c++': 'cpp',
    sh: 'bash',
    shell: 'bash',
    yml: 'yaml',
    html: 'xml',
    tsx: 'typescript',
    jsx: 'javascript',
    'c#': 'csharp',
    'objective-c': 'objc',
};

function escapeHtml(text: string): string {
    return text.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;');
}

marked.use({
    gfm: true,
    breaks: false,
    renderer: {
        link({ href, tokens, title }) {
            if (!parseFileLink(href)) {
                return false;
            }

            const tooltip = title ? ` title="${escapeHtml(title)}"` : '';

            return `<a href="${fileLinkHref(href)}"${tooltip}>${this.parser.parseInline(tokens)}</a>`;
        },
        code({ text, lang }) {
            const requested = lang?.split(/\s+/u)[0]?.toLowerCase();
            const known =
                requested && hljs.getLanguage(ALIASES[requested] ?? requested)
                    ? (ALIASES[requested] ?? requested)
                    : undefined;
            const highlighted = known ? hljs.highlight(text, { language: known }).value : escapeHtml(text);
            const label = escapeHtml(known ?? requested ?? 'text');
            const language = known ? ` language-${known}` : '';

            return `<div class="md-code"><div class="md-code__bar"><span>${label}</span><button type="button" class="md-code__copy">Copy</button></div><pre><code class="hljs${language}">${highlighted}</code></pre></div>`;
        },
    },
});

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A' && /^https?:\/\//u.test((node.getAttribute('href') ?? '').toLowerCase())) {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer');
    }

    if (node.tagName === 'INPUT' && node.hasAttribute('type') && node.getAttribute('type') === 'checkbox') {
        node.setAttribute('disabled', '');
    }
});

/** Renders assistant Markdown to sanitized HTML. Model output is untrusted, so nothing reaches the DOM unsanitized. */
export function renderMarkdown(text: string): string {
    const html = marked.parse(text, { async: false });

    return DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
}
