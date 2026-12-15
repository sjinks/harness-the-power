import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const server = await createServer({
    configFile: false,
    // The browser sanitizer needs a DOM; render Markdown as text to exercise transcript selection in Node.
    plugins: [
        {
            name: 'test-markdown-text',
            enforce: 'pre',
            resolveId: (source) => (source === './Markdown' ? '\0test-markdown' : undefined),
            load: (id) =>
                id === '\0test-markdown' ? 'export function Markdown({ text }) { return text; }' : undefined,
        },
    ],
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: 'custom',
});
after(() => server.close());
const { Transcript } = await server.ssrLoadModule('/src/renderer/components/Transcript.tsx');

function renderReasoning(part) {
    const message = { id: 'message', role: 'assistant', createdAt: new Date(0), content: { format: 2, parts: [part] } };
    const view = {
        status: 'live',
        display: null,
        messages: [message],
        liveMessages: [],
        routing: { turns: [] },
        permissions: {},
        tasks: [],
        queuedMessages: [],
        running: false,
    };
    return renderToStaticMarkup(createElement(Transcript, { app: {}, connection: {}, view }));
}

test('reasoning text takes precedence over details', () => {
    const html = renderReasoning({
        type: 'reasoning',
        reasoning: 'Primary reasoning',
        details: [{ type: 'text', text: 'Fallback detail' }],
    });
    assert.match(html, /Primary reasoning/);
    assert.doesNotMatch(html, /Fallback detail/);
});

test('empty reasoning falls back to textual details', () => {
    const html = renderReasoning({
        type: 'reasoning',
        reasoning: '   ',
        details: [{ type: 'text', text: 'Fallback detail' }],
    });
    assert.match(html, /Fallback detail/);
});

test('empty reasoning without details produces no reasoning card', () => {
    assert.doesNotMatch(renderReasoning({ type: 'reasoning', reasoning: '' }), /Thinking/);
});
