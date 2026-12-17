import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

// Load the renderer through its production TypeScript resolver rather than duplicating its state logic.
const server = await createServer({ configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(() => server.close());
const { SessionConnection } = await server.ssrLoadModule('/src/renderer/hooks/useSession.ts');

function invocationMessage(id, state, result) {
    return {
        id,
        role: 'assistant',
        createdAt: new Date('2026-01-01T00:00:00Z'),
        content: {
            format: 2,
            parts: [
                {
                    type: 'tool-invocation',
                    toolInvocation: {
                        state,
                        toolCallId: 'question-1',
                        toolName: 'ask_user',
                        args: { question: 'Color?' },
                        result,
                    },
                },
            ],
        },
    };
}

test('answering a question refreshes its saved invocation state', async (t) => {
    const question = invocationMessage('assistant-question', 'call');
    const answered = invocationMessage('assistant-question', 'result', 'User answered: Amber');
    let onEvent;
    const messages = [];
    const session = {
        state: async () => ({}),
        listMessages: async () => ({ messages: structuredClone(messages) }),
        getPermissions: async () => ({}),
        subscribe: async (options) => {
            onEvent = options.onEvent;
            return { unsubscribe() {} };
        },
    };
    const api = {
        mastra: { getAgentController: () => ({ session: () => session }) },
        resumeSession: async () => undefined,
        runStatus: async () => ({ version: 1, current: null, stops: [] }),
        goal: async () => null,
        sessionRouting: async () => ({ turns: [] }),
        contextWindow: async () => null,
    };
    session.respondToToolSuspension = async () => {
        messages[0] = answered;
    };
    const connection = new SessionConnection(api, {
        controllerId: 'controller',
        threadId: 'thread',
        onChanged() {},
        onError(error) {
            assert.fail(error);
        },
    });
    t.after(() => connection.close());
    await connection.open();
    messages.push(question);
    onEvent({ type: 'message_start', message: question });
    assert.equal(connection.view.state.liveMessages[0].content.parts[0].toolInvocation.state, 'call');

    await connection.respond('question-1', 'Amber');

    assert.equal(
        connection.view.state.messages[0].content.parts[0].toolInvocation.state,
        'result',
        'the saved invocation reaches its terminal result after the answer is accepted',
    );
    assert.equal(
        connection.view.state.liveMessages[0].content.parts[0].toolInvocation.state,
        'result',
        'the matching live copy no longer renders as running',
    );
});

test('a delivered follow-up removes only the matching queued message, even when the text is identical', async (t) => {
    let onEvent;
    const session = {
        state: async () => ({}),
        listMessages: async () => ({ messages: [] }),
        getPermissions: async () => ({}),
        subscribe: async (options) => {
            onEvent = options.onEvent;
            return { unsubscribe() {} };
        },
    };
    const api = {
        mastra: { getAgentController: () => ({ session: () => session }) },
        resumeSession: async () => undefined,
        runStatus: async () => ({ version: 1, current: null, stops: [] }),
        goal: async () => null,
        sessionRouting: async () => ({ turns: [] }),
        contextWindow: async () => null,
        sendMessage: async () => undefined,
    };
    const connection = new SessionConnection(api, {
        controllerId: 'controller',
        threadId: 'thread',
        onChanged() {},
        onError: assert.fail,
    });
    t.after(() => connection.close());
    await connection.open();
    await connection.followUp('Same text');
    await connection.followUp('Same text');
    const [first, second] = connection.view.state.queuedMessages;
    onEvent({
        type: 'message_start',
        message: {
            id: second.id,
            role: 'user',
            createdAt: new Date(),
            content: { format: 2, parts: [{ type: 'text', text: 'Same text' }] },
        },
    });
    assert.deepEqual(connection.view.state.queuedMessages, [first]);
    assert.equal(connection.view.state.liveMessages[0].id, second.id);
});

test(
    'end-of-turn reload prevents an older context refresh from replacing newer usage',
    { timeout: 10000 },
    async (t) => {
        const staleContext = Promise.withResolvers();
        const reloadContext = Promise.withResolvers();
        const reloadStarted = Promise.withResolvers();
        const reloadApplied = Promise.withResolvers();
        const initial = { estimatedTokens: 100, contextWindowTokens: 32000 };
        const older = { estimatedTokens: 200, contextWindowTokens: 32000 };
        const latest = { estimatedTokens: 300, contextWindowTokens: 32000 };
        let onEvent;
        let contextCalls = 0;
        // Only the API boundary is faked: deferred responses control request ordering without sleeps.
        const session = {
            state: async () => ({}),
            listMessages: async () => ({ messages: [] }),
            getPermissions: async () => ({}),
            subscribe: async (options) => {
                onEvent = options.onEvent;
                return { unsubscribe() {} };
            },
        };
        const api = {
            mastra: { getAgentController: () => ({ session: () => session }) },
            resumeSession: async () => undefined,
            runStatus: async () => ({ version: 1, current: null, stops: [] }),
            goal: async () => null,
            sessionRouting: async () => ({ turns: [] }),
            contextWindow: () => {
                switch (++contextCalls) {
                    case 1:
                    case 2:
                        // Opening reads the initial snapshot and reloads after subscribing.
                        return Promise.resolve(initial);
                    case 3:
                        return staleContext.promise;
                    case 4:
                        reloadStarted.resolve();
                        return reloadContext.promise;
                    default:
                        throw new Error('Unexpected context request');
                }
            },
        };
        const connection = new SessionConnection(api, {
            controllerId: 'controller',
            threadId: 'thread',
            onChanged() {},
            onError(error) {
                assert.fail(error);
            },
        });
        t.after(() => connection.close());
        await connection.open();
        const unsubscribe = connection.view.subscribe(() => {
            if (connection.view.state.contextWindow?.estimatedTokens === 300) {
                reloadApplied.resolve();
            }
        });
        t.after(unsubscribe);
        const refresh = connection.refreshContextWindow();
        onEvent({ type: 'agent_end' });
        await reloadStarted.promise;
        reloadContext.resolve(latest);
        await reloadApplied.promise;
        assert.deepEqual(connection.view.state.contextWindow, latest);
        staleContext.resolve(older);
        await refresh;
        assert.deepEqual(connection.view.state.contextWindow, latest);
    },
);
