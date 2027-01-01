import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RequestContext } from '@mastra/core/request-context';
import { LibSQLStore } from '@mastra/libsql';
import { AgentMemory } from '../dist/runtime/agent-memory.js';

test('concurrent memory updates preserve each note and a full store still accepts replacements', async () => {
    const storage = new LibSQLStore({ id: 'agent-memory-fixture', url: 'file::memory:' });
    const { read_memory: read, update_memory: update } = new AgentMemory(storage).tools();
    // Supply the session identity normally attached by the controller. Persistence uses real LibSQL.
    const context = {
        requestContext: new RequestContext([
            [
                'controller',
                {
                    threadId: 'fixture-thread',
                    resourceId: 'fixture-workspace',
                    getThreadSetting: async () => undefined,
                },
            ],
        ]),
    };
    const expected = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`note-${i}`, `Decision ${i}`]));
    await Promise.all(Object.entries(expected).map(([key, value]) => update.execute({ key, value }, context)));
    assert.deepEqual(await read.execute({}, context), { notes: expected });
    await assert.rejects(update.execute({ key: 'overflow', value: 'Extra decision' }, context), /up to 24 notes/);
    assert.deepEqual(await read.execute({}, context), { notes: expected });

    await update.execute({ key: 'note-0', value: 'Revised decision' }, context);
    assert.deepEqual(await read.execute({}, context), { notes: { ...expected, 'note-0': 'Revised decision' } });

    await update.execute({ key: 'note-0', value: null }, context);
    delete expected['note-0'];
    assert.deepEqual(await read.execute({}, context), { notes: expected });
});

test('memory management discovers persisted owners without threads and isolates workspace and owner changes', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'htp-memory-'));
    const databasePath = join(directory, 'memory.db');
    let storage = new LibSQLStore({ id: 'memory-management', url: `file:${databasePath}` });
    const desktop = '["local"]';
    const telegram = '["telegram","123","456"]';

    try {
        await storage.init();
        const store = await storage.getStore('memory');
        // The legacy resource identity must be discoverable without a surviving conversation or new registry.
        await store.updateResource({
            resourceId: 'htp:agent-memory:["ws:one","telegram","123","456"]',
            workingMemory: JSON.stringify({ preference: 'Legacy Telegram preference' }),
        });
        const memory = new AgentMemory(storage, databasePath);
        assert.deepEqual(await memory.owners('ws:one'), [
            { id: desktop, label: 'Desktop' },
            { id: telegram, label: 'Telegram user 456 (bot 123)' },
        ]);
        assert.deepEqual(await memory.owners('ws:other'), [{ id: desktop, label: 'Desktop' }]);
        assert.deepEqual(await memory.read('ws:one', telegram), { preference: 'Legacy Telegram preference' });
        await memory.update('ws:one', desktop, 'preference', 'Desktop preference');
        await memory.update('ws:other', telegram, 'preference', 'Other workspace');
        await memory.update('ws:one', telegram, 'preference', 'Updated Telegram preference');
        assert.deepEqual(await memory.read('ws:one', desktop), { preference: 'Desktop preference' });
        await memory.update('ws:one', desktop, 'preference', null);
        assert.deepEqual(await memory.read('ws:one', desktop), {});
        assert.deepEqual(await memory.clear('ws:one', telegram), {});
        assert.deepEqual(await memory.read('ws:other', telegram), { preference: 'Other workspace' });
        await storage.close();
        storage = new LibSQLStore({ id: 'memory-reopened', url: `file:${databasePath}` });
        const reopened = new AgentMemory(storage, databasePath);
        assert.deepEqual(await reopened.read('ws:one', telegram), {});
        assert.deepEqual(await reopened.read('ws:other', telegram), { preference: 'Other workspace' });
        assert.equal(
            (await reopened.owners('ws:one')).some((owner) => owner.id === telegram),
            true,
        );
    } finally {
        await storage.close();
        rmSync(directory, { recursive: true, force: true });
    }
});

test('memory management and agent writes share serialization and validation without changing transcripts', async () => {
    const storage = new LibSQLStore({ id: 'memory-shared-writes', url: 'file::memory:' });
    const memory = new AgentMemory(storage);
    const desktop = '["local"]';
    const telegram = '["telegram","123","456"]';
    const context = (conversation) => ({
        requestContext: new RequestContext([
            [
                'controller',
                {
                    threadId: 'conversation',
                    resourceId: 'ws:one',
                    getThreadSetting: async () => conversation,
                },
            ],
        ]),
    });

    try {
        const { read_memory: read, update_memory: update } = memory.tools();
        await Promise.all([
            memory.update('ws:one', desktop, 'desktop-note', '  User note  '),
            update.execute({ key: 'agent-note', value: 'Agent note' }, context()),
            update.execute({ key: 'telegram-note', value: 'Telegram note' }, context('123:456:agent')),
        ]);
        assert.deepEqual(await read.execute({}, context()), {
            notes: { 'desktop-note': 'User note', 'agent-note': 'Agent note' },
        });
        assert.deepEqual(await memory.read('ws:one', telegram), { 'telegram-note': 'Telegram note' });
        assert.deepEqual(await read.execute({}, context('123:456:ask')), {
            notes: { 'telegram-note': 'Telegram note' },
        });

        for (const [key, value] of [
            ['INVALID', 'note'],
            ['note', '  '],
            ['note', 'x'.repeat(501)],
            ['note', 42],
        ]) {
            await assert.rejects(memory.update('ws:one', desktop, key, value), { status: 400 });
        }

        await assert.rejects(memory.read('ws:one', '["other"]'), { status: 400 });
        const store = await storage.getStore('memory');
        assert.equal(await store.getThreadById({ threadId: 'conversation' }), null);
        await memory.clear('ws:one', desktop);
        assert.deepEqual(await read.execute({}, context()), { notes: {} });
        assert.deepEqual(await read.execute({}, context('123:456:agent')), {
            notes: { 'telegram-note': 'Telegram note' },
        });
    } finally {
        await storage.close();
    }
});
