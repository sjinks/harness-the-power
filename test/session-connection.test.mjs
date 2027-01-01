import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

// Load the renderer through its production TypeScript resolver rather than duplicating its state logic.
const server = await createServer({ configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(() => server.close());
const { SessionConnection } = await server.ssrLoadModule('/src/renderer/hooks/useSession.ts');
const { ApiError } = await server.ssrLoadModule('/src/renderer/api/client.ts');
const { userMessageImages } = await server.ssrLoadModule('/src/renderer/lib/messages.ts');
const webp = {
    filename: 'pixel.webp',
    mediaType: 'image/webp',
    data: 'data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA',
};

function queuedFixture(t, overrides = {}, initialQueue = [], initialEvent) {
    let onEvent;
    let onReconnect;
    const messages = [];
    const session = {
        state: async () => ({}),
        listMessages: async () => ({ messages: structuredClone(messages) }),
        getPermissions: async () => ({}),
        subscribe: async (options) => {
            onEvent = options.onEvent;
            onReconnect = options.onReconnect;

            if (initialEvent) {
                onEvent(initialEvent);
            }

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
        queuedMessages: async () => structuredClone(initialQueue),
        ...overrides,
    };
    const create = () => {
        const connection = new SessionConnection(api, {
            controllerId: 'controller',
            threadId: 'thread',
            onChanged() {},
            onError: assert.fail,
        });

        t.after(() => connection.close());

        return connection;
    };

    return { create, messages, session, emit: (event) => onEvent(event), reconnect: () => onReconnect() };
}

function toolMessage(id, calls) {
    return {
        id,
        role: 'assistant',
        content: {
            format: 2,
            parts: calls.map(([toolCallId, state]) => ({
                type: 'tool-invocation',
                toolInvocation: { toolCallId, state, toolName: 'skill_read', args: { path: toolCallId } },
            })),
        },
    };
}

test('a reused tool call ID starts without the prior execution marker', async (t) => {
    const { create, emit } = queuedFixture(t);
    const connection = create();
    await connection.open();
    const start = { type: 'tool_start', toolCallId: 'reused', toolName: 'skill_read', args: {} };
    emit(start);
    emit({ type: 'tool_update', toolCallId: 'reused', partialResult: 'htp:tool-execution-finished' });
    assert.equal(connection.view.state.finishedToolCalls.has('reused'), true);
    emit(start);
    assert.equal(connection.view.state.finishedToolCalls.has('reused'), false);
});

test('opening a parked session restores completion from its initial display snapshot', async (t) => {
    const snapshot = {
        type: 'display_state_changed',
        displayState: {
            isRunning: false,
            omProgress: { status: 'idle' },
            activeTools: {
                'fast.md': { status: 'error', partialResult: 'htp:tool-execution-finished' },
                'other.md': { status: 'error', partialResult: 'partial output' },
            },
        },
    };
    const { create, emit, messages } = queuedFixture(t, {}, [], snapshot);
    const message = toolMessage('parked-batch', [
        ['fast.md', 'call'],
        ['other.md', 'call'],
    ]);

    messages.push(message);
    const connection = create();
    await connection.open();
    assert.deepEqual(connection.view.state.messages, [message]);
    assert.deepEqual(connection.view.state.finishedToolCalls, new Set(['fast.md']));

    emit({ type: 'agent_start' });
    emit(snapshot);
    assert.equal(connection.view.state.finishedToolCalls?.has('fast.md') ?? false, false);
});

for (const boundary of ['suspension', 'reconnect']) {
    test(
        `an executed tool keeps its completion marker after ${boundary} and history reload`,
        { timeout: 10000 },
        async (t) => {
            const { create, emit, messages, reconnect } = queuedFixture(t);
            const connection = create();
            await connection.open();
            const message = toolMessage('pending-batch', [['fast.md', 'call']]);
            emit({ type: 'agent_start' });
            emit({ type: 'message_start', message });
            emit({ type: 'tool_start', toolCallId: 'fast.md', toolName: 'skill_read', args: {} });
            emit({ type: 'tool_update', toolCallId: 'fast.md', partialResult: 'htp:tool-execution-finished' });
            messages.push(message);
            const reloaded = Promise.withResolvers();
            t.after(
                connection.view.subscribe(() => {
                    if (connection.view.state.messages.some(({ id }) => id === message.id)) {
                        reloaded.resolve();
                    }
                }),
            );

            if (boundary === 'suspension') {
                emit({ type: 'agent_end', reason: 'suspended' });
            } else {
                reconnect();
            }

            await reloaded.promise;
            assert.equal(connection.view.state.finishedToolCalls?.has('fast.md'), true);
            emit({ type: 'agent_end', reason: 'complete' });
            assert.equal(connection.view.state.finishedToolCalls?.has('fast.md') ?? false, false);
        },
    );
}

test('tool completion settles the matching live card without a message-part update', async (t) => {
    const { create, emit } = queuedFixture(t);
    const connection = create();
    await connection.open();
    emit({
        type: 'message_start',
        message: toolMessage('live', [
            ['first.md', 'call'],
            ['second.md', 'call'],
            ['third.md', 'call'],
        ]),
    });
    emit({ type: 'tool_end', toolCallId: 'second.md', result: 'Second skill contents', isError: false });
    emit({ type: 'tool_end', toolCallId: 'first.md', result: 'Could not read skill', isError: true });
    emit({ type: 'tool_end', toolCallId: 'second.md', result: 'Replay', isError: false });
    assert.deepEqual(
        connection.view.state.liveMessages[0].content.parts.map(({ toolInvocation }) => toolInvocation),
        [
            {
                toolCallId: 'first.md',
                state: 'result',
                toolName: 'skill_read',
                args: { path: 'first.md' },
                result: 'Could not read skill',
                isError: true,
            },
            {
                toolCallId: 'second.md',
                state: 'result',
                toolName: 'skill_read',
                args: { path: 'second.md' },
                result: 'Second skill contents',
                isError: false,
            },
            { toolCallId: 'third.md', state: 'call', toolName: 'skill_read', args: { path: 'third.md' } },
        ],
    );
});

test('a denied tool settles its stored card after reconnecting without a live message', async (t) => {
    const { create, emit, messages } = queuedFixture(t);
    messages.push(toolMessage('stored', [['declined.md', 'approval-requested']]));
    const connection = create();
    await connection.open();
    emit({ type: 'tool_end', toolCallId: 'declined.md', result: 'Declined', isError: false, denied: true });
    const invocation = connection.view.state.messages[0].content.parts[0].toolInvocation;
    assert.equal(invocation.state, 'output-denied');
    assert.equal(invocation.result, 'Declined');
    assert.equal(invocation.isError, false);
    assert.deepEqual(connection.view.state.liveMessages, []);
});

test(
    'opening shows history before context and stream setup, then reconciles without blocking sends',
    { timeout: 10000 },
    async (t) => {
        const context = Promise.withResolvers();
        const streamRequested = Promise.withResolvers();
        const stream = Promise.withResolvers();
        const reconciliationRequested = Promise.withResolvers();
        const reconciliation = Promise.withResolvers();
        const initial = { id: 'stored', role: 'assistant', content: { format: 2, parts: [] } };
        const missed = { id: 'missed', role: 'assistant', content: { format: 2, parts: [] } };
        const usage = { estimatedTokens: 100, contextWindowTokens: 32000 };
        let contextRequests = 0;
        let historyRequests = 0;
        let onEvent;
        const { create, session } = queuedFixture(t, {
            contextWindow: () => {
                contextRequests++;

                return context.promise;
            },
        });

        session.state = async () => ({ modeId: 'agent', modelId: 'mock/previous' });

        session.subscribe = (options) => {
            onEvent = options.onEvent;
            streamRequested.resolve();

            return stream.promise;
        };

        session.listMessages = async () => {
            if (++historyRequests === 1) {
                return { messages: [initial] };
            }

            reconciliationRequested.resolve();

            return reconciliation.promise;
        };

        const connection = create();
        const opening = connection.open();
        await streamRequested.promise;
        assert.equal(connection.view.state.snapshotLoaded, true);
        assert.deepEqual(connection.view.state.messages, [initial]);
        assert.equal(connection.view.state.status, 'connecting', 'the composer still waits for the stream');
        assert.equal(connection.view.state.contextWindow, null);
        stream.resolve({ unsubscribe() {} });
        await reconciliationRequested.promise;
        assert.equal(connection.view.state.status, 'live');
        assert.deepEqual(connection.view.state.messages, [initial]);
        assert.equal(contextRequests, 1);
        onEvent({ type: 'mode_changed', modeId: 'ask' });
        onEvent({ type: 'model_changed', modelId: 'mock/selected' });
        reconciliation.resolve({ messages: [initial, missed] });
        await opening;
        assert.deepEqual(connection.view.state.messages, [initial, missed]);
        assert.equal(connection.view.state.modeId, 'ask');
        assert.equal(connection.view.state.modelId, 'mock/selected');
        assert.equal(contextRequests, 3, 'the model change and missed message each refresh context');
        const contextApplied = Promise.withResolvers();
        t.after(
            connection.view.subscribe(() => {
                if (connection.view.state.contextWindow === usage) {
                    contextApplied.resolve();
                }
            }),
        );
        context.resolve(usage);
        await contextApplied.promise;
        assert.deepEqual(connection.view.state.contextWindow, usage);
    },
);

test('failed opening reconciliation keeps the session live with its initial history', async (t) => {
    const { create, messages, session } = queuedFixture(t);
    const initial = { id: 'stored', role: 'assistant', content: { format: 2, parts: [] } };
    messages.push(initial);
    const listMessages = session.listMessages;
    let initialRead = true;

    session.listMessages = async () => {
        if (initialRead) {
            initialRead = false;

            return listMessages();
        }

        throw new Error('Reconciliation history unavailable');
    };

    const connection = create();
    await connection.open();

    assert.equal(connection.view.state.status, 'live');
    assert.equal(connection.view.state.error, undefined);
    assert.equal(connection.view.state.snapshotLoaded, true);
    assert.deepEqual(connection.view.state.messages, [initial]);
});

test('a saved model selection updates the open session without a stream event', async (t) => {
    let modelId = 'mock/previous';
    const { create, session } = queuedFixture(t, {
        setSelection: async (_threadId, selection) => {
            assert.deepEqual(selection, { kind: 'model', modelId: 'mock/selected' });
            modelId = 'mock/selected';
        },
    });

    session.state = async () => ({ modelId });
    const connection = create();
    await connection.open();
    assert.equal(connection.view.state.modelId, 'mock/previous');

    await connection.setSelection({ kind: 'model', modelId: 'mock/selected' });

    assert.equal(connection.view.state.modelId, 'mock/selected');
});

test('a model selection refresh preserves a newer streamed model', { timeout: 10000 }, async (t) => {
    const requested = Promise.withResolvers();
    const state = Promise.withResolvers();
    const { create, session, emit } = queuedFixture(t, { setSelection: async () => undefined });
    const connection = create();
    await connection.open();

    session.state = () => {
        requested.resolve();

        return state.promise;
    };

    const selection = connection.setSelection({ kind: 'model', modelId: 'mock/selected' });
    assert.equal(await Promise.race([requested.promise.then(() => 'read'), selection.then(() => 'saved')]), 'read');
    emit({ type: 'model_changed', modelId: 'mock/newer' });
    state.resolve({ modelId: 'mock/selected' });
    await selection;

    assert.equal(connection.view.state.modelId, 'mock/newer');
});

for (const failedRead of ['state', 'routing']) {
    test(`a failed ${failedRead} read preserves the saved selection and the other refresh`, async (t) => {
        const selected = { kind: 'model', modelId: 'mock/selected' };
        let saved = false;
        const { create, session } = queuedFixture(t, {
            setSelection: async () => {
                saved = true;
            },
            sessionRouting: async () => {
                if (saved && failedRead === 'routing') {
                    throw new Error('Routing unavailable');
                }

                return { turns: [], selection: saved ? selected : undefined };
            },
        });

        session.state = async () => {
            if (saved && failedRead === 'state') {
                throw new Error('State unavailable');
            }

            return { modelId: saved ? 'mock/selected' : 'mock/previous' };
        };

        const connection = create();
        await connection.open();

        await connection.setSelection(selected);

        assert.equal(connection.view.state.modelId, failedRead === 'state' ? 'mock/previous' : 'mock/selected');
        assert.deepEqual(connection.view.state.routing.selection, failedRead === 'routing' ? undefined : selected);
    });
}

for (const closeDuring of ['save', 'read']) {
    test(`closing during the model ${closeDuring} leaves the detached view unchanged`, async (t) => {
        const pending = Promise.withResolvers();
        const started = Promise.withResolvers();
        const { create, session } = queuedFixture(t, {
            setSelection: async () => {
                if (closeDuring === 'save') {
                    started.resolve();
                    await pending.promise;
                }
            },
        });

        session.state = async () => ({ modelId: 'mock/previous' });
        const connection = create();
        await connection.open();
        let reads = 0;

        session.state = async () => {
            reads++;
            started.resolve();
            await pending.promise;

            return { modelId: 'mock/selected' };
        };

        const selection = connection.setSelection({ kind: 'model', modelId: 'mock/selected' });
        assert.equal(
            await Promise.race([started.promise.then(() => 'started'), selection.then(() => 'saved')]),
            'started',
        );
        connection.close();
        pending.resolve();
        await selection;

        assert.equal(reads, closeDuring === 'save' ? 0 : 1);
        assert.equal(connection.view.state.modelId, 'mock/previous');
    });
}

test('an acknowledged agent switch updates the open session without a stream event', async (t) => {
    const { create, session } = queuedFixture(t);
    session.state = async () => ({ modeId: 'ask' });
    session.switchMode = async (modeId) => assert.equal(modeId, 'build');
    const connection = create();
    await connection.open();

    await connection.switchMode('build');

    assert.equal(connection.view.state.modeId, 'build');
});

test('closing during an agent switch still saves its implicit model', async (t) => {
    const switched = Promise.withResolvers();
    const selections = [];
    const { create, session } = queuedFixture(t, {
        setSelection: async (_threadId, selection, _workspacePath, implicit) =>
            selections.push({ selection, implicit }),
    });

    session.state = async () => ({ modeId: 'ask' });
    session.switchMode = () => switched.promise;
    const connection = create();
    await connection.open();

    const switching = connection.switchMode('build', 'mock/agent-default');
    connection.close();
    switched.resolve();
    await switching;

    assert.deepEqual(selections, [{ selection: { kind: 'model', modelId: 'mock/agent-default' }, implicit: true }]);
    assert.equal(connection.view.state.modeId, 'ask');
});

test('an agent switch acknowledgement preserves a newer streamed mode', async (t) => {
    const switched = Promise.withResolvers();
    const { create, session, emit } = queuedFixture(t);
    session.state = async () => ({ modeId: 'ask' });
    session.switchMode = () => switched.promise;
    const connection = create();
    await connection.open();

    const switching = connection.switchMode('build');
    emit({ type: 'mode_changed', modeId: 'plan' });
    switched.resolve();
    await switching;

    assert.equal(connection.view.state.modeId, 'plan');
});

test('saving the current model leaves the context window request alone', async (t) => {
    let contextRequests = 0;
    const { create, session } = queuedFixture(t, {
        setSelection: async () => undefined,
        contextWindow: async () => {
            contextRequests++;

            return null;
        },
    });

    session.state = async () => ({ modelId: 'mock/current' });
    const connection = create();
    await connection.open();
    assert.equal(contextRequests, 1);

    await connection.setSelection({ kind: 'model', modelId: 'mock/current' });

    assert.equal(contextRequests, 1);
});

test('a failed initial history read still reports an opening error', async (t) => {
    const { create, session } = queuedFixture(t);

    session.listMessages = async () => {
        throw new Error('Initial history unavailable');
    };

    const connection = create();
    await connection.open();

    assert.equal(connection.view.state.status, 'error');
    assert.equal(connection.view.state.error, 'Initial history unavailable');
    assert.notEqual(connection.view.state.snapshotLoaded, true);
});

test('a failed end-of-turn history reload still reports a connection error', { timeout: 10000 }, async (t) => {
    const { create, emit, session } = queuedFixture(t);
    const connection = create();
    await connection.open();
    assert.equal(connection.view.state.status, 'live');

    session.listMessages = async () => {
        throw new Error('End-of-turn history unavailable');
    };

    const failed = Promise.withResolvers();
    t.after(
        connection.view.subscribe(() => {
            if (connection.view.state.status === 'error') {
                failed.resolve();
            }
        }),
    );
    emit({ type: 'agent_end', reason: 'complete' });
    await failed.promise;

    assert.equal(connection.view.state.error, 'End-of-turn history unavailable');
});

test('follow-up and direct steering forward the selected image to the API', async (t) => {
    const requests = [];
    const { create } = queuedFixture(t, {
        sendMessage: async (...args) => {
            requests.push(args);
        },
    });
    const connection = create();
    await connection.followUp('Next', undefined, [webp]);
    await connection.steer('Steer', ['find_files'], [webp]);
    assert.equal(requests[0][4], true);
    assert.deepEqual(requests[0][7], [webp]);
    assert.equal(requests[1][3], true);
    assert.deepEqual(requests[1].slice(6), [['find_files'], [webp]]);
});

test('extracts attached images from a streamed user-message signal', () => {
    const message = {
        content: {
            parts: [
                {
                    type: 'data-user-message',
                    data: {
                        contents: [
                            { type: 'text', text: 'Look' },
                            { type: 'file', ...webp },
                        ],
                    },
                },
            ],
        },
    };

    assert.deepEqual(userMessageImages(message), [{ filename: 'pixel.webp', url: webp.data }]);
});

for (const action of ['cancel', 'steer']) {
    for (const status of [200, 410, 409]) {
        test(`${action} updates only the selected queued row after response ${status}`, async (t) => {
            const response = Promise.withResolvers();
            const calls = [];
            const request = (...args) => {
                calls.push(args);

                return response.promise;
            };
            const first = { id: 'first', text: 'Keep this queued' };
            const target = { id: 'second', text: 'Selected message' };
            const serverQueue = [first, target];
            const fixture = queuedFixture(t, { sendMessage: request, cancelQueuedMessage: request }, serverQueue);
            const connection = fixture.create();
            await connection.open();
            const result = connection.actOnQueuedMessage(target.id, action);
            assert.deepEqual(
                connection.view.state.queuedMessages.map(({ pending }) => pending),
                [false, true],
            );
            await connection.actOnQueuedMessage(target.id, action);
            assert.deepEqual(calls, [
                action === 'cancel'
                    ? ['thread', undefined, target.id]
                    : ['thread', undefined, target.text, true, undefined, target.id],
            ]);
            assert.equal(connection.view.state.submitting, action === 'steer');

            if (status !== 409) {
                serverQueue.pop();
            }

            if (status === 200) {
                response.resolve();
                await result;
            } else {
                const failure = assert.rejects(result, { status });
                response.reject(new ApiError('Fixture response', status));
                await failure;
                assert.equal(
                    connection.view.state.liveMessages.length,
                    0,
                    'an unsuccessful steer leaves no optimistic transcript item',
                );
            }

            const expected = status === 409 ? [first, target] : [first];
            assert.deepEqual(
                connection.view.state.queuedMessages,
                expected.map((item) => ({ ...item, pending: false })),
            );
            assert.equal(connection.view.state.submitting, false);
        });
    }
}

test(
    'cancel refreshes a reconnect snapshot that was superseded before a missed follow-up appeared',
    { timeout: 3000 },
    async (t) => {
        const target = { id: 'cancelled', text: 'Cancel this' };
        const missed = { id: 'missed', text: 'Queued while disconnected' };
        const reconnect = Promise.withResolvers();
        const cancelled = Promise.withResolvers();
        let read = 0;
        const fixture = queuedFixture(t, {
            queuedMessages: async () => {
                read++;
                if (read === 1) return [target];
                if (read === 2) return reconnect.promise;

                return [missed];
            },
            cancelQueuedMessage: async () => cancelled.promise,
        });
        const connection = fixture.create();
        await connection.open();
        fixture.emit({ type: 'follow_up_queued', count: 2 });
        assert.equal(read, 2);
        const action = connection.actOnQueuedMessage(target.id, 'cancel');
        const recovered = Promise.withResolvers();
        t.after(
            connection.view.subscribe(() => {
                if (connection.view.state.queuedMessages.some(({ id }) => id === missed.id)) recovered.resolve();
            }),
        );
        cancelled.resolve();
        await action;
        assert.equal(read, 3, 'a successful action replaces the invalidated reconnect request');
        await recovered.promise;
        reconnect.resolve([target, missed]);
        await reconnect.promise;
        assert.deepEqual(connection.view.state.queuedMessages, [{ ...missed, pending: false }]);
    },
);

test('reopening loads the pending queue and reload removes a stored item even without its live event', async (t) => {
    const delivered = { id: 'delivered', text: 'Pending text' };
    const remaining = { id: 'remaining', text: 'Other text' };
    const fixture = queuedFixture(t, {}, [delivered, remaining]);
    const first = fixture.create();
    await first.open();
    first.close();
    const reopened = fixture.create();
    await reopened.open();
    assert.deepEqual(
        reopened.view.state.queuedMessages.map(({ id }) => id),
        ['delivered', 'remaining'],
    );
    fixture.messages.push({
        id: delivered.id,
        role: 'user',
        createdAt: new Date(),
        content: { format: 2, parts: [{ type: 'text', text: delivered.text }] },
    });
    const loaded = Promise.withResolvers();
    t.after(
        reopened.view.subscribe(() => {
            if (reopened.view.state.messages.some(({ id }) => id === delivered.id)) {
                loaded.resolve();
            }
        }),
    );
    fixture.emit({ type: 'agent_end' });
    await loaded.promise;
    assert.deepEqual(reopened.view.state.queuedMessages, [{ ...remaining, pending: false }]);
});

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

async function openQuestion(t) {
    const question = invocationMessage('assistant-question', 'call');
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

    return { connection, messages, session };
}

for (const [ack, expected] of [
    [{ ok: true }, 'sent'],
    [{ ok: false, reason: 'no_pending_suspension' }, 'unavailable'],
    [{ ok: false, reason: 'not_pending' }, 'unavailable'],
]) {
    test(
        `a question response reports ${ack.reason ?? 'acceptance'} before history loads`,
        { timeout: 3000 },
        async (t) => {
            const { connection, session } = await openQuestion(t);
            const history = Promise.withResolvers();
            session.respondToToolSuspension = async () => ack;
            session.listMessages = () => history.promise;
            const updated = Promise.withResolvers();
            t.after(connection.view.subscribe(() => updated.resolve()));

            assert.equal(await connection.respond('question-1', 'Amber'), expected);
            assert.equal(connection.view.state.liveMessages[0].content.parts[0].toolInvocation.state, 'call');
            history.resolve({
                messages: [invocationMessage('assistant-question', 'result', 'User answered: Amber')],
            });
            await updated.promise;

            for (const messages of [connection.view.state.messages, connection.view.state.liveMessages]) {
                assert.equal(messages[0].content.parts[0].toolInvocation.state, 'result');
            }
        },
    );
}

for (const [reason, message] of [
    [undefined, 'The server could not accept the response.'],
    ['stale_tool_call', 'The server could not accept the response (stale_tool_call).'],
    ['aborting', 'The server could not accept the response (aborting).'],
]) {
    test(`a rejection with ${reason ?? 'no reason'} reports a submission error`, async (t) => {
        const { connection, session } = await openQuestion(t);
        session.respondToToolSuspension = async () => (reason ? { ok: false, reason } : { ok: false });
        await assert.rejects(connection.respond('question-1', 'Amber'), { message });
    });
}

test('an accepted question response stays successful when refreshing history fails', async (t) => {
    const { connection, session } = await openQuestion(t);
    session.respondToToolSuspension = async () => ({ ok: true });

    session.listMessages = async () => {
        throw new Error('History unavailable');
    };

    const before = connection.view.state;

    assert.equal(await connection.respond('question-1', 'Amber'), 'sent');

    assert.equal(connection.view.state, before);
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
                        return Promise.resolve(initial);
                    case 2:
                        return staleContext.promise;
                    case 3:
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
