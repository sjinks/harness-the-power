import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectFileContext } from '../dist/runtime/file-context.js';

async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'htp-context-followup-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'nested'));
    await writeFile(join(root, 'a.txt'), 'UNSELECTED');
    await writeFile(join(root, 'nested/b.txt'), 'SELECTED');

    return root;
}

function interceptProcess(t, replacement) {
    const original = childProcess.execFile;
    const mocked = t.mock.method(childProcess, 'execFile', (...args) => replacement(original, ...args));
    syncBuiltinESMExports();
    t.after(() => {
        mocked.mock.restore();
        syncBuiltinESMExports();
    });
}

for (const branch of ['direct', 'folder batch']) {
    for (const failure of ['spawn', 'terminated']) {
        test(`${branch} context collection rejects a ${failure} ignore subprocess after repository detection`, async (t) => {
            const root = await fixture(t);
            // Fixture setup intentionally uses the same PATH-resolved Git as the application.
            // eslint-disable-next-line sonarjs/no-os-command-from-path
            execFileSync('git', ['init', '-q', root]);
            await writeFile(join(root, '.gitignore'), 'secret.txt\n');
            await writeFile(join(root, 'secret.txt'), 'MUST_NOT_ATTACH');
            let failed = false;
            // Replace only the failing process launch; repository detection and filesystem collection remain real.
            interceptProcess(t, (execFile, command, args, options, callback) => {
                const target = branch === 'folder batch' ? args.includes('--stdin') : args.includes('-q');

                if (args[0] === 'check-ignore' && target) {
                    failed = true;

                    if (failure === 'spawn') {
                        return execFile(join(root, 'missing-git-executable'), args, options, callback);
                    }

                    return execFile(
                        process.execPath,
                        ['-e', 'process.kill(process.pid, "SIGTERM")'],
                        options,
                        callback,
                    );
                }

                return execFile(command, args, options, callback);
            });
            const path = branch === 'direct' ? join(root, 'secret.txt') : root;
            await assert.rejects(collectFileContext(root, [path]), /Could not evaluate Git ignore rules/);
            assert.equal(failed, true, 'the intended subprocess boundary must be exercised');
        });
    }
}

test('non-repository selection uses locale-independent Git diagnostics', async (t) => {
    const root = await fixture(t);
    const previous = process.env.LANG;
    process.env.LANG = 'uk_UA.UTF-8';
    t.after(() => {
        if (previous === undefined) delete process.env.LANG;
        else process.env.LANG = previous;
    });
    const locales = [];
    // Observe the real process environment instead of relying on installed Git translation catalogs.
    interceptProcess(t, (execFile, command, args, options, callback) => {
        locales.push(options.env.LC_ALL);

        return execFile(command, args, options, callback);
    });
    const snapshot = await collectFileContext(root, [join(root, 'nested/b.txt')]);
    assert.deepEqual(snapshot.files, [{ path: 'nested/b.txt', content: 'SELECTED', bytes: 8 }]);
    assert.deepEqual(locales, ['C']);
});

for (const location of ['bare repository', 'git internals']) {
    test(`an explicitly selected text file in ${location} does not require worktree ignore rules`, async (t) => {
        const root = await fixture(t);
        // eslint-disable-next-line sonarjs/no-os-command-from-path
        execFileSync('git', location === 'bare repository' ? ['init', '--bare', '-q', root] : ['init', '-q', root]);
        const workspace = location === 'bare repository' ? root : join(root, '.git');
        await writeFile(join(workspace, 'note.txt'), 'REFERENCE');
        const snapshot = await collectFileContext(workspace, [join(workspace, 'note.txt')]);
        assert.deepEqual(snapshot.files, [{ path: 'note.txt', content: 'REFERENCE', bytes: 9 }]);
        assert.deepEqual(snapshot.excluded, []);
    });
}

for (const selection of ['folder', 'mixed direct', 'socket only']) {
    test(
        `${selection} selection excludes a Unix socket without reading unselected files`,
        { timeout: 10_000 },
        async (t) => {
            const root = await fixture(t);
            const socketPath = join(root, 'nested/socket');
            const socket = createServer();
            await new Promise((resolve, reject) => {
                socket.once('error', reject);
                socket.listen(socketPath, resolve);
            });
            t.after(() => new Promise((resolve) => socket.close(resolve)));
            let paths = [socketPath];

            if (selection === 'folder') {
                paths = [root];
            } else if (selection === 'mixed direct') {
                paths = [socketPath, join(root, 'nested/b.txt')];
            }

            if (selection === 'socket only') {
                await assert.rejects(collectFileContext(root, paths), /No supported text files/);

                return;
            }

            const snapshot = await collectFileContext(root, paths);
            const expected = [{ path: 'nested/b.txt', content: 'SELECTED', bytes: 8 }];

            if (selection === 'folder') {
                expected.unshift({ path: 'a.txt', content: 'UNSELECTED', bytes: 10 });
            }

            assert.deepEqual(snapshot.files, expected);
            assert.deepEqual(snapshot.excluded, [{ path: 'nested/socket', reason: 'Not a regular file' }]);
        },
    );
}
