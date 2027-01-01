import assert from 'node:assert/strict';
import { once } from 'node:events';
import fsPromises, { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer, request, Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { A2aListener } from '../dist/runtime/integrations/a2a/listener.js';
import { A2aService } from '../dist/runtime/integrations/a2a/service.js';

const enabled = { enabled: true, requireAuthentication: false };
const cardPath = '/api/.well-known/fixture/agent-card.json';

async function fixture(t) {
    const dir = await mkdtemp(join(tmpdir(), 'htp-a2a-listener-'));
    const workspace = { path: dir, name: 'Fixture', trusted: true, resourceId: 'resource' };
    // The workspace boundary avoids a model/runtime; listener, HTTP adapter and SQLite remain real.
    const workspaces = { find: () => workspace };
    const options = { workspaces, dataDir: dir };
    const owners = new Set();
    t.after(async () => {
        try {
            await Promise.all(Array.from(owners, (owner) => owner.close()));
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    return {
        options,
        workspaces,
        forget: (owner) => owners.delete(owner),
        async listener() {
            const listener = await A2aListener.create(options);
            owners.add(listener);

            return listener;
        },
        async recoverable(overrides = {}) {
            const listener = await A2aListener.createRecoverable({ ...options, ...overrides });
            owners.add(listener);

            return listener;
        },
        async service() {
            const service = await A2aService.create(options);
            owners.add(service);

            return service;
        },
        async publish(listener) {
            await listener.publish({ id: 'fixture', workspacePath: dir, name: 'Fixture' });
        },
    };
}

function captureServers(t) {
    const servers = [];
    const listen = Server.prototype.listen;
    t.mock.method(Server.prototype, 'listen', function (...args) {
        servers.push(this);

        return listen.apply(this, args);
    });

    return servers;
}

async function occupyPort(t) {
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => server.close(resolve)));

    return server.address().port;
}

function failBind(t, port) {
    const listen = Server.prototype.listen;

    // Port 0 normally cannot collide: redirect only the bind to a real occupied local port.
    return t.mock.method(Server.prototype, 'listen', function (_port, host, callback) {
        return listen.call(this, port, host, callback);
    });
}

async function get(url, path = cardPath) {
    const response = await fetch(`${url}${path}`, { signal: AbortSignal.timeout(5000) });
    const body = await response.text();

    return { status: response.status, body };
}

async function assertDisconnected(url) {
    await assert.rejects(get(url), { name: 'TypeError' });
}

// Regression: a failed enable must roll back both enabled and the previous authentication policy durably.
test('bind failure rolls back configuration and a later enable can recover', { timeout: 10000 }, async (t) => {
    const f = await fixture(t);
    const listener = await f.listener();
    const port = await occupyPort(t);
    const bind = failBind(t, port);
    await assert.rejects(listener.configure(enabled), { code: 'EADDRINUSE' });
    const failed = await listener.status();
    assert.equal(failed.enabled, false);
    assert.equal(failed.requireAuthentication, true);
    assert.equal(failed.status, 'error');
    assert.equal(failed.url, null);
    await listener.close();

    bind.mock.restore();
    const restarted = await f.listener();
    const saved = await restarted.status();
    assert.equal(saved.enabled, false);
    assert.equal(saved.requireAuthentication, true);
    assert.equal(saved.status, 'off');
    assert.equal(saved.url, null);
    await f.publish(restarted);
    const ready = await restarted.configure(enabled);
    assert.equal(ready.status, 'ready');
    assert.equal((await get(ready.url)).status, 200);
});

// Regression: successful startup cleanup must not swallow or replace the original bind failure.
test('startup bind failure closes the service and preserves the bind error', { timeout: 10000 }, async (t) => {
    const f = await fixture(t);
    const seed = await f.service();
    await seed.configure(enabled);
    await seed.close();
    const port = await occupyPort(t);
    const bind = failBind(t, port);
    const close = A2aService.prototype.close;
    const cleanup = t.mock.method(A2aService.prototype, 'close', function () {
        return close.call(this);
    });

    await assert.rejects(A2aListener.create(f.options), { code: 'EADDRINUSE' });
    assert.equal(cleanup.mock.callCount(), 1);
    cleanup.mock.restore();
    bind.mock.restore();
    const restarted = await f.listener();
    assert.equal((await restarted.status()).status, 'ready');
});

// Regression: startup failure must release the service and preserve both failures if its cleanup rejects.
test('startup bind and cleanup failures are reported together', { timeout: 10000 }, async (t) => {
    const f = await fixture(t);
    const seed = await f.service();
    await seed.configure(enabled);
    await seed.close();
    const port = await occupyPort(t);
    const bind = failBind(t, port);
    // Startup has no task watchers to fail naturally; inject only after real storage cleanup completes.
    const cleanupError = new Error('fixture service cleanup failure');
    const close = A2aService.prototype.close;
    const cleanup = t.mock.method(A2aService.prototype, 'close', async function () {
        await close.call(this);

        throw cleanupError;
    });

    await assert.rejects(A2aListener.create(f.options), (error) => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.errors.length, 2);
        assert.equal(error.errors[0].code, 'EADDRINUSE');
        assert.equal(error.errors[1], cleanupError);
        assert.equal(error.cause, cleanupError);

        return true;
    });
    assert.equal(cleanup.mock.callCount(), 1);
    cleanup.mock.restore();
    bind.mock.restore();
    const restarted = await f.listener();
    assert.equal((await restarted.status()).status, 'ready');
});

// Regression: errors emitted after listening must invalidate discovery and fail closed on the old socket.
test(
    'post-start listener errors fail closed and reconfiguration restores a working socket',
    { timeout: 10000 },
    async (t) => {
        const f = await fixture(t);
        const servers = captureServers(t);
        const listener = await f.listener();
        await f.publish(listener);
        const ready = await listener.configure(enabled);
        assert.equal((await get(ready.url)).status, 200);
        const [server] = servers;
        server.emit('error', new Error('fixture late listener error'));
        server.emit('error', new Error('fixture duplicate listener error'));
        const failed = await listener.status();
        assert.equal(failed.enabled, true);
        assert.equal(failed.status, 'error');
        assert.equal(failed.url, null);
        assert.deepEqual(await get(ready.url), { status: 503, body: '' });

        const recovered = await listener.configure(enabled);
        assert.equal(recovered.status, 'ready');
        assert.equal(servers.length, 2);
        assert.equal(server.listening, false);
        assert.equal((await get(recovered.url)).status, 200);
    },
);

// Regression: an unfinished HTTP body must not hold shutdown open, even with concurrent close callers.
test(
    'concurrent close terminates an active slow body and rejects further administration',
    { timeout: 10000 },
    async (t) => {
        const f = await fixture(t);
        const servers = captureServers(t);
        const listener = await f.listener();
        await f.publish(listener);
        const ready = await listener.configure(enabled);
        const received = once(servers[0], 'request');
        const client = request(`${ready.url}/api/a2a/fixture`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'content-length': '1000' },
        });

        t.after(() => client.destroy());
        // A dropped in-flight connection is the shutdown contract, not a successful RPC response.
        client.on('error', () => undefined);
        const disconnected = new Promise((resolve) => client.once('close', resolve));
        client.write('{');
        await received;
        const closing = listener.close();
        assert.equal(listener.close(), closing);
        await assert.rejects(listener.status(), { status: 503 });
        await assert.rejects(listener.configure(enabled), { status: 503 });
        await assert.rejects(listener.issueCaller({ name: 'Late caller', agentIds: ['fixture'] }), { status: 503 });
        await closing;
        await disconnected;
        assert.equal(servers[0].listening, false);
        await assertDisconnected(ready.url);
        assert.equal(listener.close(), closing);
    },
);

// Regression: dropping the transport must not let close finish before an accepted service operation drains.
test('close waits for an active service request after disconnecting its transport', { timeout: 10000 }, async (t) => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    // Register before the fixture cleanup so assertion failures cannot leave service shutdown blocked.
    t.after(() => release.resolve());
    const f = await fixture(t);

    f.workspaces.createSession = async () => {
        entered.resolve();
        await release.promise;

        throw new Error('fixture session creation failed');
    };

    const listener = await f.listener();
    await f.publish(listener);
    const ready = await listener.configure(enabled);
    const response = fetch(`${ready.url}/api/a2a/fixture`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'message/send',
            params: {
                message: { messageId: 'active', role: 'user', parts: [{ kind: 'text', text: 'Work' }] },
            },
        }),
        signal: AbortSignal.timeout(5000),
    });
    const disconnected = assert.rejects(response, { name: 'TypeError' });
    await entered.promise;
    let closed = false;
    const closing = listener.close();
    const completion = closing.then(() => {
        closed = true;
    });

    assert.equal(listener.close(), closing);
    await disconnected;
    assert.equal(closed, false, 'service operation is still blocked after the socket is closed');
    release.resolve();
    await completion;
    assert.equal(closed, true);
    await assertDisconnected(ready.url);
});

// Regression: socket cleanup failure must reject close, still close storage, and remain visible to all callers.
test('close propagates socket cleanup failure while still closing its service', { timeout: 10000 }, async (t) => {
    const f = await fixture(t);
    const servers = captureServers(t);
    const listener = await f.listener();
    const ready = await listener.configure(enabled);
    const cleanupError = new Error('fixture socket cleanup failure');
    const server = servers[0];
    const close = server.close;
    // Node offers no deterministic close-error trigger; keep real socket teardown before reporting failure.
    const failure = t.mock.method(server, 'close', function (callback) {
        return close.call(this, () => callback(cleanupError));
    });
    const serviceClose = A2aService.prototype.close;
    const cleanup = t.mock.method(A2aService.prototype, 'close', function () {
        return serviceClose.call(this);
    });
    const closing = listener.close();
    assert.equal(listener.close(), closing);
    await assert.rejects(closing, (error) => error === cleanupError);
    // Its intentionally sticky rejection has been checked; do not retry it in fixture cleanup.
    f.forget(listener);
    await assert.rejects(listener.close(), (error) => error === cleanupError);
    assert.equal(failure.mock.callCount(), 1);
    assert.equal(cleanup.mock.callCount(), 1);
    assert.equal(server.listening, false);
    await assertDisconnected(ready.url);
    failure.mock.restore();
    cleanup.mock.restore();
    const reopened = await f.service();
    assert.equal(reopened.status().enabled, true);
});

// Regression 4960538887: failed socket cleanup must not replace the bind error.
test('listen preserves bind and socket cleanup failures', { timeout: 10000 }, async (t) => {
    const f = await fixture(t);
    const listener = await f.listener();
    const port = await occupyPort(t);
    const bind = failBind(t, port);
    const cleanupError = new Error('socket cleanup failed after bind');
    // An unbound server has no sockets; report a deterministic teardown failure once, then allow retry.
    const close = Server.prototype.close;
    const cleanup = t.mock.method(Server.prototype, 'close', function (callback) {
        cleanup.mock.restore();

        return close.call(this, () => callback(cleanupError));
    });

    await assert.rejects(listener.configure(enabled), (error) => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.errors.length, 2);
        assert.equal(error.errors[0].code, 'EADDRINUSE');
        assert.equal(error.errors[1], cleanupError);
        assert.equal(error.cause, cleanupError);

        return true;
    });
    assert.equal((await listener.status()).status, 'error');
    bind.mock.restore();
    assert.equal((await listener.configure(enabled)).status, 'ready');
});

// Regression 4960538932: both teardown failures survive and duplicate callers share the same rejection.
test('close retains socket and service errors together', { timeout: 10000 }, async (t) => {
    const f = await fixture(t);
    const servers = captureServers(t);
    const listener = await f.listener();
    const ready = await listener.configure(enabled);
    const socketError = new Error('socket close failed');
    const serviceError = new Error('service close failed');
    const server = servers[0];
    const close = server.close;
    // Complete real cleanup before injecting failures so the fixture cannot leak sockets or storage.
    t.mock.method(server, 'close', function (callback) {
        return close.call(this, () => callback(socketError));
    });
    const serviceClose = A2aService.prototype.close;
    const serviceCleanup = t.mock.method(A2aService.prototype, 'close', async function () {
        await serviceClose.call(this);

        throw serviceError;
    });
    const closing = listener.close();
    assert.equal(listener.close(), closing);
    await assert.rejects(closing, (error) => {
        assert.ok(error instanceof AggregateError);
        assert.deepEqual(error.errors, [socketError, serviceError]);
        assert.equal(error.cause, socketError);

        return true;
    });
    f.forget(listener);
    assert.equal(serviceCleanup.mock.callCount(), 1);
    await assertDisconnected(ready.url);
});

// Single-error identity is part of 4960538932, not just compound aggregation.
test('close preserves a lone service cleanup error', async (t) => {
    const f = await fixture(t);
    const listener = await f.listener();
    const failure = new Error('service-only cleanup failure');
    const close = A2aService.prototype.close;
    t.mock.method(A2aService.prototype, 'close', async function () {
        await close.call(this);

        throw failure;
    });
    await assert.rejects(listener.close(), (error) => error === failure);
    f.forget(listener);
});

// Regression 4960538623: a corrupt optional store remains visibly unavailable and explicitly recoverable.
test('recoverable startup exposes storage failure and configuration retries after repair', async (t) => {
    const f = await fixture(t);
    const database = join(f.options.dataDir, 'a2a.db');
    await writeFile(database, 'not a sqlite database');
    const errors = [];
    const listener = await f.recoverable({
        log: { error: (...args) => errors.push(args) },
    });
    const failed = await listener.status();
    assert.equal(failed.status, 'error');
    assert.equal(failed.url, null);
    assert.equal(failed.enabled, false);
    assert.equal(errors.length, 1);
    assert.match(errors[0][0], /Conversation deletion is blocked until storage is repaired or explicitly reset/u);
    assert.match(errors[0][1].error, /Error/u);
    await assert.rejects(listener.publish({ id: 'fixture', workspacePath: f.options.dataDir, name: 'Fixture' }), {
        status: 503,
    });
    await assert.rejects(listener.configure(enabled));
    assert.equal((await listener.status()).status, 'error');
    // Simulate an operator quarantining the corrupt database; application recovery must never delete it.
    await rename(database, `${database}.quarantined`);
    const ready = await listener.configure(enabled);
    assert.equal(ready.status, 'ready');
    await f.publish(listener);
    assert.equal((await get(ready.url)).status, 200);
});

// Bind startup failure must retain persisted publications and allow settings-driven recovery.
test('recoverable startup preserves settings after bind failure', { timeout: 10000 }, async (t) => {
    const f = await fixture(t);
    const seed = await f.service();
    await f.publish(seed);
    await seed.configure(enabled);
    await seed.close();
    const port = await occupyPort(t);
    const bind = failBind(t, port);
    const listener = await f.recoverable();
    assert.equal((await listener.status()).status, 'error');
    assert.equal((await listener.status()).url, null);
    bind.mock.restore();
    const ready = await listener.configure(enabled);
    assert.equal(ready.publications[0].id, 'fixture');
    assert.equal((await get(ready.url)).status, 200);
});

for (const failedFile of ['a2a.db-wal', 'a2a.db-shm', 'a2a.db']) {
    test(`partial reset at ${failedFile} preserves database until sidecars are archived`, async (t) => {
        const f = await fixture(t);
        const database = join(f.options.dataDir, 'a2a.db');
        await writeFile(database, 'not a sqlite database');
        const listener = await f.recoverable();
        await writeFile(`${database}-wal`, 'old wal');
        await writeFile(`${database}-shm`, 'old shm');

        // Inject only the filesystem failure; real SQLite recovery must remain fail-closed.
        const originalRename = fsPromises.rename;
        const fault = t.mock.method(fsPromises, 'rename', async (source, destination) => {
            if (source === join(f.options.dataDir, failedFile)) {
                throw Object.assign(new Error('Archive unavailable'), { code: 'EACCES' });
            }

            return originalRename(source, destination);
        });

        syncBuiltinESMExports();

        try {
            await assert.rejects(listener.resetStorage({ confirmation: 'RESET A2A STORAGE' }), { status: 503 });
            assert.equal(await readFile(database, 'utf8'), 'not a sqlite database');
            assert.equal((await listener.status()).storageUnavailable, true);
        } finally {
            fault.mock.restore();
            syncBuiltinESMExports();
        }

        const reset = await listener.resetStorage({ confirmation: 'RESET A2A STORAGE' });
        assert.equal(reset.enabled, false);
        assert.equal(reset.status, 'off');
        const archives = (await readdir(f.options.dataDir)).filter((name) => name.startsWith('a2a-reset-'));

        for (const [filename, expected] of [
            ['a2a.db', 'not a sqlite database'],
            ['a2a.db-wal', 'old wal'],
            ['a2a.db-shm', 'old shm'],
        ]) {
            const contents = await Promise.all(
                archives.map(async (archive) => {
                    try {
                        return await readFile(join(f.options.dataDir, archive, filename), 'utf8');
                    } catch (error) {
                        if (error.code === 'ENOENT') {
                            return null;
                        }

                        throw error;
                    }
                }),
            );

            assert.equal(contents.filter((value) => value === expected).length, 1);
        }
    });
}

test('configuration after partial archival cannot initialize a fresh database beside stale sidecars', async (t) => {
    const f = await fixture(t);
    const database = join(f.options.dataDir, 'a2a.db');
    await writeFile(database, 'not a sqlite database');
    const listener = await f.recoverable();
    await writeFile(`${database}-wal`, 'old wal');
    await writeFile(`${database}-shm`, 'old shm');

    const originalRename = fsPromises.rename;
    const fault = t.mock.method(fsPromises, 'rename', async (source, destination) => {
        if (source === `${database}-shm`) {
            throw Object.assign(new Error('Archive unavailable'), { code: 'EACCES' });
        }

        return originalRename(source, destination);
    });

    syncBuiltinESMExports();

    try {
        await assert.rejects(listener.resetStorage({ confirmation: 'RESET A2A STORAGE' }), { status: 503 });
    } finally {
        fault.mock.restore();
        syncBuiltinESMExports();
    }

    await assert.rejects(listener.configure({ enabled: false, requireAuthentication: true }), { status: 503 });
    assert.equal(await readFile(database, 'utf8'), 'not a sqlite database');
    assert.equal((await listener.status()).storageUnavailable, true);
    const reset = await listener.resetStorage({ confirmation: 'RESET A2A STORAGE' });
    assert.equal(reset.status, 'off');
    assert.equal(reset.enabled, false);
});

test('initialization failure after reset archival preserves archived files and allows recovery', async (t) => {
    const f = await fixture(t);
    const database = join(f.options.dataDir, 'a2a.db');
    await writeFile(database, 'not a sqlite database');
    const listener = await f.recoverable();
    await writeFile(`${database}-wal`, 'old wal');
    await writeFile(`${database}-shm`, 'old shm');

    // Fail only fresh service initialization, leaving archival and later SQLite recovery real.
    const fault = t.mock.method(A2aService, 'create', async () => {
        throw new Error('Fresh storage initialization unavailable');
    });

    try {
        await assert.rejects(listener.resetStorage({ confirmation: 'RESET A2A STORAGE' }), { status: 503 });
        const failed = await listener.status();
        assert.equal(failed.storageUnavailable, true);
        assert.equal(failed.status, 'error');
        assert.equal(failed.enabled, false);
        assert.equal(failed.url, null);
        await assert.rejects(readFile(database), { code: 'ENOENT' });

        const archives = (await readdir(f.options.dataDir)).filter((name) => name.startsWith('a2a-reset-'));
        assert.equal(archives.length, 1);
        const archive = join(f.options.dataDir, archives[0]);

        for (const [filename, expected] of [
            ['a2a.db', 'not a sqlite database'],
            ['a2a.db-wal', 'old wal'],
            ['a2a.db-shm', 'old shm'],
        ]) {
            assert.equal(await readFile(join(archive, filename), 'utf8'), expected);
            await assert.rejects(readFile(join(f.options.dataDir, filename)), { code: 'ENOENT' });
        }
    } finally {
        fault.mock.restore();
    }

    const recovered = await listener.configure({ enabled: false, requireAuthentication: true });
    assert.equal(recovered.status, 'off');
    assert.equal(recovered.enabled, false);
    assert.notEqual(recovered.storageUnavailable, true);
    assert.deepEqual(recovered.publications, []);
    assert.deepEqual(recovered.callers, []);
    const archives = (await readdir(f.options.dataDir)).filter((name) => name.startsWith('a2a-reset-'));
    assert.equal(archives.length, 1);
    assert.equal(await readFile(join(f.options.dataDir, archives[0], 'a2a.db'), 'utf8'), 'not a sqlite database');
});

// A failed factory still returns an owner whose close is safe without successful recovery.
test('unavailable listener closes once and rejects late recovery', async (t) => {
    const f = await fixture(t);
    await writeFile(join(f.options.dataDir, 'a2a.db'), 'not a sqlite database');
    const listener = await f.recoverable();
    const closing = listener.close();
    assert.equal(listener.close(), closing);
    await closing;
    await assert.rejects(listener.configure(enabled), { status: 503 });
});
