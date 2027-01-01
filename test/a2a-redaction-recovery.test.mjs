import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createClient } from '@libsql/client';
import { A2aLedger } from '../dist/runtime/integrations/a2a/ledger.js';

function task(overrides = {}) {
    return {
        id: '00000000-0000-4000-8000-000000000001',
        callerId: 'fixture-caller',
        agentId: 'fixture-agent',
        messageId: 'fixture-message',
        contentDigest: 'a'.repeat(64),
        workspacePath: '/fixture/workspace',
        resourceId: 'fixture-resource',
        sessionId: 'deleted-session',
        state: 'completed',
        statusMessage: 'Completed.',
        output: 'Private saved answer.',
        timestamp: '2026-01-01T00:00:00.000Z',
        ...overrides,
    };
}

async function fixture(t) {
    const dir = await mkdtemp(join(tmpdir(), 'htp-a2a-redaction-recovery-'));
    const f = {
        ledger: undefined,
        db: undefined,
        close() {
            f.ledger?.close();
            f.db?.close();
            f.ledger = undefined;
            f.db = undefined;
        },
        async open() {
            f.ledger = await A2aLedger.create(dir);
            f.db = createClient({ url: pathToFileURL(join(dir, 'a2a.db')).href });
        },
    };

    t.after(async () => {
        try {
            f.close();
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });
    await f.open();

    return f;
}

async function assertIntent(db) {
    const result = await db.execute('SELECT workspace_path, session_id FROM a2a_deleted_sessions');
    assert.deepEqual(
        result.rows.map((row) => ({ workspacePath: row.workspace_path, sessionId: row.session_id })),
        [{ workspacePath: '/fixture/workspace', sessionId: 'deleted-session' }],
    );
}

async function assertRedactedAndDeduplicated(ledger) {
    const saved = await ledger.get('00000000-0000-4000-8000-000000000001');
    assert.ok(saved, 'redaction must retain the task rather than delete its deduplication key');
    assert.equal(saved.state, 'failed');
    assert.equal(saved.output, '');
    assert.equal(saved.sessionId, null);
    assert.match(saved.statusMessage, /local conversation was deleted/u);
    assert.match(saved.statusMessage, /will not be replayed/u);

    const original = await ledger.original('fixture-caller', 'fixture-agent', 'fixture-message');
    assert.ok(original);
    assert.equal(original.id, '00000000-0000-4000-8000-000000000001');
    assert.equal(original.contentDigest, 'a'.repeat(64));
    assert.equal(original.output, '');
    assert.equal(original.sessionId, null);
    assert.equal(original.state, 'failed');

    await assert.rejects(
        ledger.reserve(task({ id: '00000000-0000-4000-8000-000000000099' })),
        /UNIQUE constraint failed/u,
        'a new task ID must not permit replay of the same caller/agent/message key',
    );
    assert.equal(await ledger.get('00000000-0000-4000-8000-000000000099'), undefined);
}

test('failed output redaction retains a durable intent and recovery rejects until redaction can finish', async (t) => {
    const f = await fixture(t);
    await f.ledger.reserve(task());

    // A real SQLite trigger injects only the output-write failure; persistence and recovery remain real.
    await f.db.execute(`CREATE TRIGGER reject_redaction BEFORE UPDATE OF value ON a2a_tasks
        WHEN OLD.id = '00000000-0000-4000-8000-000000000001'
            AND json_extract(NEW.value, '$.output') = ''
        BEGIN
            SELECT RAISE(ABORT, 'fixture output redaction blocked');
        END`);

    await assert.rejects(
        f.ledger.redactSession('/fixture/workspace', 'deleted-session'),
        /fixture output redaction blocked/u,
    );
    await assertIntent(f.db);
    assert.deepEqual(await f.ledger.get('00000000-0000-4000-8000-000000000001'), task());

    f.close();
    await f.open();
    await assertIntent(f.db);
    await assert.rejects(f.ledger.recover(), /fixture output redaction blocked/u);
    await assertIntent(f.db);
    assert.deepEqual(await f.ledger.get('00000000-0000-4000-8000-000000000001'), task());

    await f.db.execute('DROP TRIGGER reject_redaction');
    await f.ledger.recover();
    await assertRedactedAndDeduplicated(f.ledger);

    // A second restart must neither resurrect output nor release the message key for replay.
    f.close();
    await f.open();
    await f.ledger.recover();
    await assertRedactedAndDeduplicated(f.ledger);
});

test('successful session redaction removes only matching output and preserves message deduplication after restart', async (t) => {
    const f = await fixture(t);
    const otherSession = task({
        id: '00000000-0000-4000-8000-000000000002',
        messageId: 'other-session-message',
        sessionId: 'retained-session',
        output: 'Retained session answer.',
    });
    const otherWorkspace = task({
        id: '00000000-0000-4000-8000-000000000003',
        messageId: 'other-workspace-message',
        workspacePath: '/fixture/other-workspace',
        output: 'Retained workspace answer.',
    });

    await f.ledger.reserve(task());
    await f.ledger.reserve(otherSession);
    await f.ledger.reserve(otherWorkspace);

    await f.ledger.redactSession('/fixture/workspace', 'deleted-session');
    await assertIntent(f.db);
    await assertRedactedAndDeduplicated(f.ledger);
    assert.deepEqual(await f.ledger.get(otherSession.id), otherSession);
    assert.deepEqual(await f.ledger.get(otherWorkspace.id), otherWorkspace);

    f.close();
    await f.open();
    await f.ledger.recover();
    await assertRedactedAndDeduplicated(f.ledger);
    assert.deepEqual(await f.ledger.get(otherSession.id), otherSession);
    assert.deepEqual(await f.ledger.get(otherWorkspace.id), otherWorkspace);
});
