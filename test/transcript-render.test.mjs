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
            resolveId: (source) =>
                source === './Markdown' || source === '../Markdown' ? '\0test-markdown' : undefined,
            load: (id) =>
                id === '\0test-markdown' ? 'export function Markdown({ text }) { return text; }' : undefined,
        },
    ],
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: 'custom',
});

after(() => server.close());
const { Transcript } = await server.ssrLoadModule('/src/renderer/components/Transcript.tsx');

function assistantMessage(id, time, ...parts) {
    return { id, role: 'assistant', createdAt: new Date(time), content: { format: 2, parts } };
}

function renderTranscript({ messages, liveMessages = [], display = null, queuedMessages = [] }) {
    const view = {
        status: 'live',
        display,
        messages,
        liveMessages,
        routing: { turns: [] },
        permissions: {},
        tasks: [],
        queuedMessages,
        running: false,
    };
    const state = { sessionActions: new Map() };
    const app = { state, store: { subscribe: () => () => {} } };
    const connection = { threadId: 'test' };

    return renderToStaticMarkup(createElement(Transcript, { app, connection, view }));
}

test('queued messages show cancel and steer actions and disable them during a pending operation', () => {
    const html = renderTranscript({
        messages: [],
        queuedMessages: [
            { id: 'first', text: 'Review the draft', pending: false },
            { id: 'second', text: 'Run the checks', pending: true },
        ],
    });

    assert.match(html, /aria-label="Steer with queued message: Review the draft">Steer/);
    assert.match(html, /aria-label="Cancel queued message: Review the draft">Cancel/);
    assert.match(html, /aria-label="Steer with queued message: Run the checks" disabled="">Steer/);
    assert.match(html, /aria-label="Cancel queued message: Run the checks" disabled="">Cancel/);
});

test('a failed steer says the message will only send if retried', () => {
    const html = renderTranscript({
        messages: [],
        queuedMessages: [{ id: 'failed', text: 'Review the draft', pending: false, retry: true }],
    });

    assert.match(html, /will not send automatically\. Choose Steer to retry or Cancel to remove it/);
    assert.doesNotMatch(html, /Queued for after this turn/);
});

function renderPart(part, display = null) {
    return renderTranscript({ messages: [assistantMessage('message', 0, part)], display });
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

test('a completed invocation that returns a subagent error shows failure', () => {
    const html = renderPart(delegation({ content: 'Review failed', isError: true }), {
        activeSubagents: {
            'agent-call': { agentType: 'generic', task: 'Review a change', status: 'error' },
        },
    });

    assert.match(html, /cyber-icon--error/);
    assert.doesNotMatch(html, /cyber-icon--check/);
});

test('subagent details stay with the tool call when the message moves from streaming to history', () => {
    const call = assistantMessage('call', 100, delegation({ content: 'Review complete' }));
    const later = assistantMessage('later', 300, { type: 'text', text: 'Later assistant reply' });
    const display = {
        activeSubagents: {
            'agent-call': {
                agentType: 'generic',
                task: 'Review a change',
                status: 'completed',
                startedAt: 200,
                modelId: 'mock/resolved',
            },
        },
    };

    for (const view of [
        { messages: [later], liveMessages: [call], display },
        { messages: [call, later], display },
    ]) {
        const html = renderTranscript(view);
        assert.equal([...html.matchAll(/Review a change/g)].length, 1);
        assert.match(html, />mock\/resolved<\/span>[\s\S]*Later assistant reply/);
    }
});

test('a subagent without a matching message appears at its start time', () => {
    const messages = [
        assistantMessage('before', 100, { type: 'text', text: 'Before nested delegation' }),
        assistantMessage('after', 300, { type: 'text', text: 'After nested delegation' }),
    ];
    const html = renderTranscript({
        messages,
        display: {
            activeSubagents: {
                nested: { agentType: 'reviewer', task: 'Nested task details', status: 'completed', startedAt: 200 },
            },
        },
    });

    assert.match(html, /Before nested delegation[\s\S]*Nested task details[\s\S]*After nested delegation/);
});
