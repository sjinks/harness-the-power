import assert from 'node:assert/strict';
import test from 'node:test';
import { observe } from './helpers/runtime.mjs';

function fixture() {
    let onEvent;
    let closed = false;
    const client = {
        getAgentController: () => ({
            session: () => ({
                subscribe: async (options) => {
                    onEvent = options.onEvent;

                    return { unsubscribe: () => (closed = true) };
                },
            }),
        }),
    };

    return { observer: observe(client, 'controller', 'thread'), emit: (event) => onEvent(event), closed: () => closed };
}

test('observer returns buffered and newly received events to independent waiters', async () => {
    const f = fixture();
    const early = { type: 'early' };
    f.emit(early);
    assert.equal(await f.observer.waitFor((event) => event.type === 'early'), early);

    const first = f.observer.waitFor((event) => event.type === 'first');
    const second = f.observer.waitFor((event) => event.type === 'second');
    await Promise.resolve();
    const last = { type: 'second' };
    const next = { type: 'first' };
    f.emit(last);
    f.emit(next);
    assert.deepEqual(await Promise.all([first, second]), [next, last]);
    assert.deepEqual(f.observer.events, [early, last, next]);
    f.observer.close();
    assert.equal(f.closed(), true);
});

test('observer reports timed-out event waits and rejects predicate errors', async () => {
    const f = fixture();
    await assert.rejects(
        f.observer.waitFor(() => false, { timeoutMs: 10, label: 'missing' }),
        /Timed out waiting for missing/,
    );
    const failure = new Error('predicate failed');
    const waiting = f.observer.waitFor(() => {
        throw failure;
    });

    await Promise.resolve();
    f.emit({ type: 'event' });
    await assert.rejects(waiting, failure);
    f.observer.close();
});
