import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DeliveryTelegramAdapter, TelegramDeliveryError } from '../dist/runtime/telegram-delivery.js';

function fixture(t, respond) {
    const requests = [];
    const logs = [];
    const backoff = Promise.withResolvers();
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
        warn: (message, fields) => {
            logs.push({ message, ...fields });
            if (fields.retry) backoff.resolve();
        },
        error: () => {},
        debug: () => {},
    };
    const adapter = new DeliveryTelegramAdapter(
        { botToken: '123:synthetic', longMessages: 'split' },
        lifetime.signal,
        log,
    );

    return { adapter, lifetime, requests, logs, backoff: backoff.promise };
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

test('an in-budget retry-after delays the next request', { timeout: 5_000 }, async (t) => {
    const times = [];
    const { adapter, requests } = fixture(t, (request, attempt) => {
        times.push(performance.now());

        return attempt === 1 ? rejection(429, 1) : success(request);
    });

    await adapter.postMessage('telegram:123', 'Wait for the provider');
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0], requests[1]);
    // Allow timer precision error, while distinguishing the provider delay from the base 125 ms backoff.
    assert.ok(times[1] - times[0] >= 990, 'retried before the one-second retry-after elapsed');
});

test('retry-after skips a send that would start with less than one second left', { timeout: 5_000 }, async (t) => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const { adapter, requests } = fixture(t, (request, attempt) => {
        now = 28_001;

        return attempt === 1 ? rejection(429, 1) : success(request);
    });

    await assert.rejects(adapter.postMessage('telegram:123', 'Retain me'), { classification: 'exhausted' });
    assert.equal(requests.length, 1);
});

test('a delayed backoff timer cannot start a send with less than one second left', { timeout: 5_000 }, async (t) => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const { adapter, requests, backoff } = fixture(t, (request, attempt) =>
        attempt === 1 ? rejection(503) : success(request),
    );
    const rejected = assert.rejects(adapter.postMessage('telegram:123', 'Retain me'), { classification: 'exhausted' });
    await backoff;
    now = 29_001;
    await rejected;
    assert.equal(requests.length, 1);
});

test('a send can retry with exactly one second left', { timeout: 5_000 }, async (t) => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const { adapter, requests, backoff } = fixture(t, (request, attempt) => {
        now = attempt === 1 ? 28_875 : 29_000;

        return attempt === 1 ? rejection(503) : success(request);
    });

    const delivery = adapter.postMessage('telegram:123', 'Retry at the boundary');
    await backoff;
    now = 29_000;
    await delivery;
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0], requests[1]);
});

test('explicit rejections of rich replies retry the original rich payload', { timeout: 5_000 }, async (t) => {
    const { adapter, requests } = fixture(t, (request, attempt) => (attempt === 1 ? rejection(503) : success(request)));
    await adapter.postMessage('telegram:123', { markdown: '**Rich reply**' });
    assert.deepEqual(
        requests.map(({ method }) => method),
        ['sendRichMessage', 'sendRichMessage'],
    );
    assert.deepEqual(requests[0].body.rich_message, { markdown: '**Rich reply**' });
    assert.deepEqual(requests[1], requests[0]);
});

test('permanent rejection is not retried', async (t) => {
    const { adapter, requests } = fixture(t, () => rejection(403));
    await assert.rejects(adapter.postMessage('telegram:123', 'Retain me'));
    assert.equal(requests.length, 1);
});

test('ambiguous send completion is not retried', async (t) => {
    const { adapter, requests, logs } = fixture(t, () => {
        throw new TypeError('Connection lost after request');
    });

    await assert.rejects(adapter.postMessage('telegram:123', 'Possibly delivered'), { classification: 'ambiguous' });
    assert.equal(requests.length, 1);
    assert.ok(logs.some(({ classification, reason }) => classification === 'ambiguous' && reason === 'transport'));
    assert.doesNotMatch(JSON.stringify(logs), /Connection lost after request/u);
});

test('a gateway error without an explicit Telegram rejection does not replay a send', async (t) => {
    const { adapter, requests } = fixture(t, () =>
        globalThis.Response.json({ upstream: 'unavailable' }, { status: 503 }),
    );

    await assert.rejects(adapter.postMessage('telegram:123', 'Possibly delivered'), { classification: 'ambiguous' });
    assert.equal(requests.length, 1);
});

test('a replacement job can acknowledge while the old job cancels its backoff', { timeout: 5_000 }, async (t) => {
    const { adapter, requests, logs, backoff } = fixture(t, ({ body }) =>
        body.message_id === 1 ? rejection(429, 10) : globalThis.Response.json({ ok: true, result: true }),
    );
    const job = new AbortController();
    const reaction = adapter.withSignal(job.signal, () => adapter.addReaction('telegram:123', '1', 'eyes'));
    const rejected = assert.rejects(reaction, { name: 'TelegramDeliveryError', classification: 'cancelled' });
    await backoff;
    job.abort();
    const replacement = new AbortController();
    await adapter.withSignal(replacement.signal, () => adapter.addReaction('telegram:123', '2', 'eyes'));
    await rejected;
    assert.deepEqual(
        requests.map(({ method, body }) => [method, body.message_id]),
        [
            ['setMessageReaction', 1],
            ['setMessageReaction', 2],
        ],
    );
    assert.deepEqual(
        logs.filter(({ message }) => message === 'Telegram delivery cancelled'),
        [{ message: 'Telegram delivery cancelled', method: 'setMessageReaction', attempt: 1 }],
    );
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
    const { adapter, lifetime, requests, logs } = fixture(t, success);
    lifetime.abort();
    await assert.rejects(
        adapter.postMessage('telegram:123', 'Not sent'),
        (error) => error instanceof TelegramDeliveryError && error.classification === 'cancelled',
    );
    assert.deepEqual(requests, []);
    assert.deepEqual(logs, [{ message: 'Telegram delivery cancelled', method: 'sendMessage', attempt: 0 }]);
});
