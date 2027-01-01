import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { WorkspaceManager } from '../dist/runtime/workspaces.js';

for (const outcome of ['resolve', 'reject']) {
    test(`session deletion preserves data until abort ${outcome}s`, async (t) => {
        const dir = await mkdtemp(join(tmpdir(), 'htp-delete-abort-'));
        const transcript = join(dir, 'transcripts', 'thread.jsonl');
        const thread = join(dir, 'thread');
        await mkdir(join(dir, 'transcripts'));
        await writeFile(transcript, 'transcript');
        await writeFile(thread, 'thread');

        const manager = new WorkspaceManager({
            mastra: { observability: { flush: async () => undefined } },
            dataDir: dir,
            settings: { get: () => ({}), onChange() {} },
            mcp: { onToolsChanged: () => () => undefined },
            log: { warn() {} },
        });

        t.after(async () => {
            await manager.shutdown();
            await rm(dir, { recursive: true, force: true });
        });

        let finishAbort;
        let failAbort;
        let signalStarted;
        const started = new Promise((resolve) => {
            signalStarted = resolve;
        });
        const abortPending = new Promise((resolve, reject) => {
            finishAbort = resolve;
            failAbort = reject;
        });
        // Model the native session and storage boundary, while using real files for observable deletion.
        const session = {
            abort: () => {
                signalStarted();

                return abortPending;
            },
            abortSettled: async () => undefined,
            thread: { delete: async () => unlink(thread) },
        };
        const workspace = {
            built: { controller: { getSession: async () => session, deleteSession: async () => undefined } },
            hooks: { sessionEnded: async () => undefined },
        };

        t.mock.method(manager, 'quick', () => workspace);

        const deletion = manager.deleteSession(undefined, 'thread');
        await started;
        await setImmediate();
        assert.equal(await readFile(transcript, 'utf8'), 'transcript');
        assert.equal(await readFile(thread, 'utf8'), 'thread');

        if (outcome === 'reject') {
            const error = new Error('abort failed');
            const rejected = assert.rejects(deletion, error);
            failAbort(error);
            await rejected;
            assert.equal(await readFile(transcript, 'utf8'), 'transcript');
            assert.equal(await readFile(thread, 'utf8'), 'thread');
        } else {
            finishAbort();
            await deletion;
            await assert.rejects(readFile(transcript), { code: 'ENOENT' });
            await assert.rejects(readFile(thread), { code: 'ENOENT' });
        }
    });
}
