import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

const server = await createServer({ configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(() => server.close());
const { SessionConnection } = await server.ssrLoadModule('/src/renderer/hooks/useSession.ts');

const initialTasks = [1, 2, 3, 4].map((id) => ({
    id: String(id),
    content: `Task ${id}`,
    activeForm: `Working on task ${id}`,
    status: id <= 2 ? 'completed' : 'pending',
}));
const completedTasks = initialTasks.map((task) => ({ ...task, status: 'completed' }));

function displayEvent(tasks, isRunning = false) {
    return {
        type: 'display_state_changed',
        displayState: { tasks: structuredClone(tasks), isRunning, omProgress: { status: 'idle' } },
    };
}

async function fixture(
    t,
    { initialDisplayTasks, readInitialState = async () => ({ tasks: initialTasks }), onSubscribe = () => {} } = {},
) {
    let subscription;
    let readState = readInitialState;
    // Fake only the transport: exercise the real connection's event and snapshot handling.
    const session = {
        state: () => readState(),
        listMessages: async () => ({ messages: [] }),
        getPermissions: async () => ({}),
        subscribe: async (options) => {
            subscription = options;
            onSubscribe(options);

            if (initialDisplayTasks !== undefined) {
                options.onEvent(displayEvent(initialDisplayTasks));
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

    return {
        connection,
        event: (event) => subscription.onEvent(event),
        reconnect: () => subscription.onReconnect(),
        state: (reader) => {
            readState = reader;
        },
    };
}

function waitForTasks(connection, expected) {
    if (connection.view.state.tasks === expected) {
        return Promise.resolve();
    }

    return new Promise((resolve) => {
        const unsubscribe = connection.view.subscribe(() => {
            if (connection.view.state.tasks === expected) {
                unsubscribe();
                resolve();
            }
        });
    });
}

test('successive task events advance the panel from 2/4 to 4/4 during a run', { timeout: 10000 }, async (t) => {
    const { connection, event } = await fixture(t);
    assert.deepEqual(
        connection.view.state.tasks.map(({ status }) => status),
        ['completed', 'completed', 'pending', 'pending'],
    );
    event({ type: 'agent_start' });
    const thirdCompleted = initialTasks.map((task) => (task.id === '3' ? { ...task, status: 'completed' } : task));
    event({ type: 'task_updated', tasks: thirdCompleted });
    assert.equal(connection.view.state.tasks.filter(({ status }) => status === 'completed').length, 3);
    event({
        type: 'task_updated',
        tasks: thirdCompleted.map((task) => (task.id === '4' ? { ...task, status: 'in_progress' } : task)),
    });
    assert.equal(connection.view.state.tasks[3].status, 'in_progress');
    event({ type: 'task_updated', tasks: completedTasks });
    assert.deepEqual(
        connection.view.state.tasks.map(({ status }) => status),
        ['completed', 'completed', 'completed', 'completed'],
    );
});

test('initial unhydrated display frames preserve restored tasks and still update run state', async (t) => {
    const { connection, event } = await fixture(t, { initialDisplayTasks: [] });
    assert.deepEqual(connection.view.state.tasks, initialTasks);
    event(displayEvent([], true));
    assert.deepEqual(connection.view.state.tasks, initialTasks);
    assert.equal(connection.view.state.running, true);
});

test('explicit task clearing survives a stale nonempty display frame', async (t) => {
    const { connection, event } = await fixture(t, { initialDisplayTasks: initialTasks });
    event({ type: 'task_updated', tasks: [] });
    assert.deepEqual(connection.view.state.tasks, []);
    event(displayEvent(initialTasks));
    assert.deepEqual(connection.view.state.tasks, []);
});

for (const [change, tasks] of [
    ['completed', completedTasks],
    ['cleared', []],
]) {
    test(`opening recovers tasks ${change} between the initial read and subscription`, async (t) => {
        let persistedTasks = initialTasks;
        const { connection } = await fixture(t, {
            initialDisplayTasks: [],
            readInitialState: async () => {
                const snapshotTasks = persistedTasks;
                // Persistence changes after the first read, while neither task_updated
                // nor agent_end can reach the not-yet-subscribed connection.
                persistedTasks = tasks;

                return { tasks: snapshotTasks };
            },
        });

        assert.deepEqual(connection.view.state.tasks, tasks);
        assert.equal(connection.view.state.status, 'live');
    });
}

test('the post-subscription reload preserves newer streamed task updates', async (t) => {
    let emit;
    let readState = async () => {
        readState = async () => {
            emit({ type: 'task_updated', tasks: completedTasks });

            return { tasks: initialTasks };
        };

        return { tasks: initialTasks };
    };
    const { connection } = await fixture(t, {
        readInitialState: () => readState(),
        onSubscribe: ({ onEvent }) => {
            emit = onEvent;
        },
    });

    assert.deepEqual(connection.view.state.tasks, completedTasks);
});

for (const trigger of ['agent_end', 'reconnect']) {
    test(`${trigger} restores authoritative tasks after missed updates`, { timeout: 10000 }, async (t) => {
        const fixtureState = await fixture(t, { initialDisplayTasks: initialTasks });
        fixtureState.state(async () => ({ tasks: completedTasks }));
        const restored = waitForTasks(fixtureState.connection, completedTasks);

        if (trigger === 'reconnect') {
            fixtureState.reconnect();
        } else {
            fixtureState.event({ type: trigger });
        }

        // Mastra emits a synthetic display frame immediately after agent_end, even
        // when the task mirror has not changed. Frames are deserialized copies.
        fixtureState.event(displayEvent(initialTasks));
        await restored;
        assert.deepEqual(fixtureState.connection.view.state.tasks, completedTasks);
        // Later display-only updates must not resurrect the stale mirror either.
        fixtureState.event(displayEvent(initialTasks));
        assert.deepEqual(fixtureState.connection.view.state.tasks, completedTasks);
    });
}

test('an older snapshot cannot overwrite task events received during reload', { timeout: 10000 }, async (t) => {
    const { connection, event, state } = await fixture(t);
    const pending = Promise.withResolvers();
    const reloaded = Promise.withResolvers();
    state(() => pending.promise);
    const unsubscribe = connection.view.subscribe(() => {
        if (connection.view.state.modeId === 'reloaded') {
            reloaded.resolve();
        }
    });

    t.after(unsubscribe);
    event({ type: 'agent_end' });
    event({ type: 'task_updated', tasks: completedTasks });
    pending.resolve({ modeId: 'reloaded', tasks: initialTasks });
    await reloaded.promise;
    assert.deepEqual(connection.view.state.tasks, completedTasks);
});

test('reconnection can clear a task list removed on the server', { timeout: 10000 }, async (t) => {
    const { connection, reconnect, state } = await fixture(t);
    const empty = [];
    state(async () => ({ tasks: empty }));
    const restored = waitForTasks(connection, empty);
    reconnect();
    await restored;
    assert.deepEqual(connection.view.state.tasks, []);
});
