import assert from 'node:assert/strict';
import { test } from 'node:test';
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
