import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import { route } from '../dist/runtime/http/route.js';

test('route adapter forwards the actual path, query, raw request, JSON body and status', async () => {
    const app = new Hono();
    const registration = route('/items/:id', 'POST', async (c) =>
        c.json(
            {
                id: c.req.param('id'),
                query: c.req.query('filter'),
                method: c.req.raw.method,
                input: await c.req.json(),
            },
            201,
        ),
    );

    app.post(registration.path, registration.handler);

    const response = await app.request('/items/test?filter=active', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
    });

    assert.equal(response.status, 201);
    assert.match(response.headers.get('content-type'), /^application\/json/u);
    assert.deepEqual(await response.json(), {
        id: 'test',
        query: 'active',
        method: 'POST',
        input: { enabled: true },
    });
});

test('route adapter does not pretend that a missing path parameter is a string', async () => {
    const app = new Hono();
    const registration = route('/items', 'GET', async (c) => c.json({ id: c.req.param('id') }));
    app.get(registration.path, registration.handler);

    const response = await app.request('/items');

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'Missing path parameter: id' });
});
