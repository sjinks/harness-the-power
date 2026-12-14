import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DeliveryTelegramAdapter } from '../dist/runtime/telegram-delivery.js';

function fixture(t, respond) {
    const requests = [];
    const logs = [];
    // Replace only the external transport; exercise the adapter's real serialization and error mapping.
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        const request = { method: String(url).split('/').at(-1), body: JSON.parse(options.body) };
        requests.push(request);
        return respond(request, requests.length);
    });
    t.mock.method(Math, 'random', () => 0);
    const lifetime = new AbortController();
    const log = {
        info: (message, fields) => logs.push({ message, ...fields }),
        warn: (message, fields) => logs.push({ message, ...fields }),
        error: () => {},
        debug: () => {},
    };
    const adapter = new DeliveryTelegramAdapter(
        { botToken: '123:synthetic', longMessages: 'split' },
        lifetime.signal,
        log,
    );
    return { adapter, lifetime, requests, logs };
}

function rejection(code, retryAfter) {
    return globalThis.Response.json(
        { ok: false, error_code: code, description: 'Synthetic rejection', parameters: { retry_after: retryAfter } },
        { status: code },
    );
}

function success(request) {
    return globalThis.Response.json({
        ok: true,
        result: { message_id: 1, date: 0, chat: { id: 123, type: 'private' }, text: request.body.text },
    });
}

test('explicit transient rejection retries the same request and then delivers', { timeout: 5_000 }, async (t) => {
    const { adapter, requests } = fixture(t, (request, attempt) => (attempt === 1 ? rejection(503) : success(request)));
    await adapter.postMessage('telegram:123', 'Preserve this reply');
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0], requests[1]);
});

test('transient rejection exhausts a bounded number of attempts', { timeout: 5_000 }, async (t) => {
    const { adapter, requests } = fixture(t, () => rejection(503));
    await assert.rejects(adapter.postMessage('telegram:123', 'Retain me'), { classification: 'exhausted' });
    assert.equal(requests.length, 4);
});

test('retry-after beyond the delivery budget is not shortened or retried early', async (t) => {
    const { adapter, requests } = fixture(t, () => rejection(429, 31));
    await assert.rejects(adapter.postMessage('telegram:123', 'Retain me'), { classification: 'exhausted' });
    assert.equal(requests.length, 1);
});

test('permanent rejection is not retried', async (t) => {
    const { adapter, requests } = fixture(t, () => rejection(403));
    await assert.rejects(adapter.postMessage('telegram:123', 'Retain me'));
    assert.equal(requests.length, 1);
});

test('ambiguous send completion is not retried', async (t) => {
    const { adapter, requests } = fixture(t, () => {
        throw new TypeError('Connection lost after request');
    });
    await assert.rejects(adapter.postMessage('telegram:123', 'Possibly delivered'), { classification: 'ambiguous' });
    assert.equal(requests.length, 1);
});

test('completed job cancels reaction retry before another request can be sent', async (t) => {
    const firstAttempt = Promise.withResolvers();
    const { adapter, requests } = fixture(t, () => {
        firstAttempt.resolve();
        return rejection(429, 10);
    });
    const job = new AbortController();
    const reaction = adapter.withSignal(job.signal, () => adapter.addReaction('telegram:123', '1', 'eyes'));
    const rejected = assert.rejects(reaction);
    await firstAttempt.promise;
    job.abort();
    await rejected;
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'setMessageReaction');
});

test('multipart retry resumes the rejected chunk without repeating delivered chunks', { timeout: 5_000 }, async (t) => {
    const delivered = [];
    const { adapter, requests } = fixture(t, (request, attempt) => {
        if (attempt === 2) return rejection(503);
        delivered.push(request.body.text);
        return success(request);
    });
    await adapter.postMessage('telegram:123', 'a'.repeat(4_000) + '\n' + 'b'.repeat(1_000));

    assert.equal(requests.length, 3);
    assert.deepEqual(requests[1], requests[2]);
    assert.equal(delivered.length, 2);
    assert.equal(delivered[0], 'a'.repeat(4_000));
    assert.equal(delivered[1], 'b'.repeat(1_000));
});

test('multipart exhaustion preserves the first delivered chunk without replaying it', { timeout: 5_000 }, async (t) => {
    const { adapter, requests } = fixture(t, (request, attempt) =>
        attempt === 1 ? success(request) : rejection(429, 0),
    );
    await assert.rejects(adapter.postMessage('telegram:123', 'a'.repeat(4_000) + '\n' + 'b'.repeat(1_000)), {
        classification: 'exhausted',
    });
    assert.equal(requests.length, 5);
    assert.equal(requests[0].body.text, 'a'.repeat(4_000));
    assert.deepEqual(
        requests.slice(1).map(({ body }) => body.text),
        Array(4).fill('b'.repeat(1_000)),
    );
});

test('disconnect prevents queued replies from issuing requests', async (t) => {
    const { adapter, lifetime, requests } = fixture(t, success);
    lifetime.abort();
    await assert.rejects(adapter.postMessage('telegram:123', 'Not sent'));
    assert.deepEqual(requests, []);
});
