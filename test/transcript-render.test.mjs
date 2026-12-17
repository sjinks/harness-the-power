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

function renderPart(part, display = null) {
    const message = { id: 'message', role: 'assistant', createdAt: new Date(0), content: { format: 2, parts: [part] } };
    const view = {
        status: 'live',
        display,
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
    const html = renderPart({
        type: 'reasoning',
        reasoning: 'Primary reasoning',
        details: [{ type: 'text', text: 'Fallback detail' }],
    });
    assert.match(html, /Primary reasoning/);
    assert.doesNotMatch(html, /Fallback detail/);
});

test('empty reasoning falls back to textual details', () => {
    const html = renderPart({
        type: 'reasoning',
        reasoning: '   ',
        details: [{ type: 'text', text: 'Fallback detail' }],
    });
    assert.match(html, /Fallback detail/);
});

test('empty reasoning without details produces no reasoning card', () => {
    assert.doesNotMatch(renderPart({ type: 'reasoning', reasoning: '' }), /Thinking/);
});

function delegation(result) {
    return {
        type: 'tool-invocation',
        toolInvocation: {
            state: result ? 'result' : 'call',
            toolCallId: 'agent-call',
            toolName: 'subagent',
            args: { agentType: 'generic', task: 'Review a change', modelId: 'mock/requested' },
            result,
        },
    };
}

test('a running subagent card shows the model from the start event', () => {
    const html = renderPart(delegation(), {
        activeSubagents: {
            'agent-call': { agentType: 'generic', task: 'Review a change', status: 'running', modelId: 'mock/live' },
        },
    });
    assert.match(html, />mock\/live<\/span>/);
    assert.doesNotMatch(html, /mock\/requested/);
});

test('a saved subagent card shows the recorded model', () => {
    const html = renderPart(
        delegation({ content: 'Review complete', subagentUsage: { modelId: 'mock/saved', usage: {}, children: [] } }),
    );
    assert.match(html, />mock\/saved<\/span>/);
    assert.doesNotMatch(html, /mock\/requested/);
});

test('a saved subagent card without recorded model metadata omits the requested model', () => {
    const html = renderPart(delegation({ content: 'Review complete' }));
    assert.match(html, /Review a change/);
    assert.doesNotMatch(html, /mock\/requested/);
});
