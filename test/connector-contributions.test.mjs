import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { collectConnectorSessionHooks } from '../dist/runtime/plugins/connectors.js';
import { createTelegramConnector } from '../dist/runtime/plugins/telegram.js';
import { createLogger } from '../dist/runtime/log.js';
import { TelegramService } from '../dist/runtime/telegram.js';

test('connector registration validates all identities before invoking any session hooks', () => {
    const connector = {
        id: 'htp.fixture',
        channelSessionHooks: { promptForSession: assert.fail, backgroundProcessExited: assert.fail },
    };

    assert.throws(() => collectConnectorSessionHooks([connector, connector]), /Duplicate built-in plugin ID/u);

    for (const id of ['', 'fixture', 'htp..fixture', 'htp.fixture\n', 'htp.fixture\u0000']) {
        assert.throws(
            () => collectConnectorSessionHooks([connector, { ...connector, id }]),
            /Invalid built-in plugin ID/u,
        );
    }

    assert.deepEqual(collectConnectorSessionHooks([]), {});
    assert.deepEqual(collectConnectorSessionHooks([{ id: 'htp.empty', channelSessionHooks: {} }]), {});
});

test('connector prompts remain session scoped and a competing owner is an explicit error', () => {
    const first = {
        id: 'htp.first',
        channelSessionHooks: { promptForSession: (id) => (id === 'first' ? 'First assignment' : undefined) },
    };
    const second = {
        id: 'htp.second',
        channelSessionHooks: { promptForSession: (id) => (id === 'second' ? 'Second assignment' : undefined) },
    };
    const hooks = collectConnectorSessionHooks([first, second]);

    assert.equal(hooks.promptForSession('first'), 'First assignment');
    assert.equal(hooks.promptForSession('second'), 'Second assignment');
    assert.equal(hooks.promptForSession('ordinary-chat'), undefined);
    assert.equal(hooks.promptForSession(), undefined);
    assert.equal(hooks.backgroundProcessExited, undefined);

    const competing = collectConnectorSessionHooks([
        first,
        { ...second, channelSessionHooks: { promptForSession: () => 'Other assignment' } },
    ]);

    assert.throws(() => competing.promptForSession('first'), /Competing channel prompts .*htp.first and htp.second/u);
});

test('process-exit notification preserves event identity and order even if an observer throws', () => {
    const event = { threadId: 'chat', pid: 'fixture', exitCode: 17 };
    const seen = [];
    const error = new Error('observer failed');
    const connector = (id, notify) => ({
        id: `htp.${id}`,
        channelSessionHooks: {
            backgroundProcessExited: (received) => {
                assert.equal(received, event);
                seen.push(id);
                notify?.();
            },
        },
    });
    const hooks = collectConnectorSessionHooks([
        connector('first', () => {
            throw error;
        }),
        connector('second'),
    ]);

    assert.equal(hooks.promptForSession, undefined);
    assert.throws(
        () => hooks.backgroundProcessExited(event),
        (actual) => actual === error,
    );
    assert.deepEqual(seen, ['first', 'second']);

    const otherError = new Error('another observer failed');
    const failing = collectConnectorSessionHooks([
        connector('first', () => {
            throw error;
        }),
        connector('second', () => {
            throw otherError;
        }),
    ]);

    assert.throws(
        () => failing.backgroundProcessExited(event),
        (actual) => {
            assert.ok(actual instanceof AggregateError);
            assert.deepEqual(actual.errors, [error, otherError]);

            return true;
        },
    );
});

test('the process-exit observer contract rejects asynchronous callbacks at compile time', () => {
    const require = createRequire(import.meta.url);
    const result = spawnSync(
        process.execPath,
        [
            require.resolve('typescript/bin/tsc'),
            '--noEmit',
            '--allowJs',
            '--checkJs',
            '--strict',
            '--skipLibCheck',
            '--module',
            'NodeNext',
            '--moduleResolution',
            'NodeNext',
            '--target',
            'ES2023',
            fileURLToPath(new URL('./helpers/connector-sync-contract.mjs', import.meta.url)),
        ],
        { encoding: 'utf8' },
    );

    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('Telegram contribution owns a background startup rejection without logging its details', async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'htp-telegram-connector-'));
    const logs = [];
    const pending = Promise.withResolvers();
    const start = t.mock.method(TelegramService.prototype, 'start', () => pending.promise);
    const connector = createTelegramConnector({ dataDir, log: createLogger('fixture', {}, (line) => logs.push(line)) });

    try {
        const service = await connector.start({});
        assert.ok(service instanceof TelegramService);
        assert.equal(start.mock.callCount(), 1);
        assert.deepEqual(logs, []);

        // The runtime must already be able to publish readiness even though
        // connection startup is still pending. Its later rejection is owned.
        pending.reject(new Error('synthetic credential in rejected error'));
        await Promise.resolve();
        assert.equal(logs.length, 1);
        assert.match(logs[0], /Telegram connector startup failed/u);
        assert.doesNotMatch(logs[0], /synthetic credential/u);
    } finally {
        pending.resolve();
        await connector.close();
        await rm(dataDir, { recursive: true, force: true });
    }
});
