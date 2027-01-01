import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { TelegramProgress } from '../dist/runtime/telegram-progress.js';

test('Telegram reports the latest activity every two minutes and pauses for user input and completion', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const delivered = [];
    const progress = new TelegramProgress(async (text) => delivered.push(text));
    progress.reply('Task received.');
    progress.working('Preparing the agent session.');

    t.mock.timers.tick(119_999);
    await setImmediate();
    assert.deepEqual(delivered, ['Task received.']);
    progress.working('Running execute command.');
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(delivered.at(-1), 'Still working. Running execute command.');
    progress.working('Waiting for the model to respond.');
    t.mock.timers.tick(120_000);
    await setImmediate();
    assert.equal(delivered.at(-1), 'Still working. Waiting for the model to respond.');

    progress.pause();
    progress.reply('Approve this tool.');
    t.mock.timers.tick(360_000);
    await setImmediate();
    assert.equal(delivered.length, 4);
    assert.equal(delivered.at(-1), 'Approve this tool.');

    progress.working('Writing a response.');
    t.mock.timers.tick(120_000);
    await setImmediate();
    assert.equal(delivered.at(-1), 'Still working. Writing a response.');
    progress.pause();
    progress.reply('Done.');
    t.mock.timers.tick(360_000);
    await setImmediate();
    assert.equal(delivered.length, 6);
    assert.equal(delivered.at(-1), 'Done.');
});

test('failed replies do not block subsequent ordered replies', async () => {
    const attempted = [];
    const completed = Promise.withResolvers();
    const progress = new TelegramProgress(async (text) => {
        attempted.push(text);
        if (text === 'First') throw new Error('Delivery rejected');
        if (text === 'Third') completed.resolve();
    });

    progress.reply('First');
    progress.reply('Second');
    progress.reply('Third');
    await completed.promise;
    assert.deepEqual(attempted, ['First', 'Second', 'Third']);
});

test('a slow Telegram send does not queue obsolete updates ahead of the result', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const receipt = Promise.withResolvers();
    const delivered = [];
    const progress = new TelegramProgress(async (message) => {
        if (message === 'Task received.') await receipt.promise;
        delivered.push(message);
    });

    progress.reply('Task received.');
    progress.working('Preparing the session.');
    t.mock.timers.tick(360_000);
    progress.pause();
    progress.reply('Done.');
    receipt.resolve();
    await setImmediate();
    assert.deepEqual(delivered, ['Task received.', 'Done.']);
});
