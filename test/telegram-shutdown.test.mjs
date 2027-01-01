import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TelegramService } from '../dist/runtime/telegram.js';

test('shutdown during webhook verification does not start Telegram polling', { timeout: 3000 }, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'htp-telegram-shutdown-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const file = join(directory, 'telegram.json');
    writeFileSync(
        file,
        JSON.stringify({
            enabled: true,
            senderIds: ['123'],
            workspacePath: '',
            modeId: 'build',
            botToken: '123:fixture',
        }),
    );
    const entered = Promise.withResolvers();
    const webhook = Promise.withResolvers();
    let calls = 0;
    const fetch = t.mock.method(globalThis, 'fetch', () => {
        calls += 1;
        if (calls > 1) return Promise.reject(new Error('unexpected polling request'));
        entered.resolve();

        return webhook.promise;
    });
    const service = new TelegramService(file, {}, { warn() {} }, 'http://127.0.0.1:1');
    const starting = service.start();
    await entered.promise;
    const stopping = service.shutdown();
    webhook.resolve({ ok: true, json: async () => ({ ok: true, result: { url: '' } }) });
    await Promise.all([starting, stopping]);
    assert.equal(fetch.mock.callCount(), 1);
});
