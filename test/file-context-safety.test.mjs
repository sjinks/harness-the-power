import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { collectFileContext } from '../dist/runtime/file-context.js';
import { listDirectory } from '../dist/runtime/files.js';

async function fixture(t) {
    const home = await fs.mkdtemp(join(tmpdir(), 'htp-context-safety-'));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const root = join(home, 'workspace');
    const outside = join(home, 'outside');
    await fs.mkdir(join(root, 'nested'), { recursive: true });
    await fs.mkdir(outside);
    await fs.writeFile(join(root, 'nested/b.txt'), 'workspace content');
    await fs.writeFile(join(outside, 'b.txt'), 'private outside content');

    return { home, root, outside };
}

function intercept(t, method, replacement) {
    // Only the syscall timing is intercepted; collection, real descriptors and files remain real.
    const original = fs[method];
    const mock = t.mock.method(fs, method, (...args) => replacement(original, ...args));
    syncBuiltinESMExports();
    t.after(() => {
        mock.mock.restore();
        syncBuiltinESMExports();
    });
}

test('unsupported platforms reject collection explicitly without a path-based fallback', async (t) => {
    const { root } = await fixture(t);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');

    try {
        Object.defineProperty(process, 'platform', { value: 'darwin' });
        await assert.rejects(collectFileContext(root, [root]), /requires Linux with \/proc mounted/);
    } finally {
        Object.defineProperty(process, 'platform', platform);
    }
});

test('an unavailable descriptor filesystem reports the prerequisite and closes the root handle', async (t) => {
    const { root } = await fixture(t);
    const handles = [];
    intercept(t, 'open', async (open, ...args) => {
        const handle = await open(...args);
        handles.push(handle);

        return handle;
    });
    intercept(t, 'lstat', async (lstat, path, ...args) => {
        if (path.startsWith('/proc/self/fd/')) {
            throw Object.assign(new Error('Fixture proc unavailable'), { code: 'ENOENT' });
        }

        return lstat(path, ...args);
    });
    await assert.rejects(collectFileContext(root, [root]), /accessible \/proc descriptor filesystem/);
    assert.equal(handles.length, 1);
    assert.equal(handles[0].fd, -1);
});

test('a symlink workspace root and regular-file intermediate components are rejected', async (t) => {
    const { home, root } = await fixture(t);
    const link = join(home, 'root-link');
    await fs.symlink(root, link);
    await assert.rejects(collectFileContext(link, [link]), { code: 'ENOTDIR' });
    await assert.rejects(collectFileContext(root, [join(root, 'nested/b.txt/child')]), { code: 'ENOTDIR' });
});

for (const selection of ['file', 'folder']) {
    test(`ancestor replacement immediately before ${selection} read cannot redirect captured content`, async (t) => {
        const { root, outside } = await fixture(t);
        let replaced = false;
        intercept(t, 'open', async (open, path, ...options) => {
            if (!replaced && path.endsWith('/b.txt')) {
                replaced = true;
                await fs.rename(join(root, 'nested'), join(root, 'original'));
                await fs.symlink(outside, join(root, 'nested'));
            }

            return open(path, ...options);
        });
        const path = selection === 'file' ? join(root, 'nested/b.txt') : join(root, 'nested');
        const snapshot = await collectFileContext(root, [path]);
        assert.equal(replaced, true, 'the replacement must occur at the actual open boundary');
        assert.deepEqual(snapshot.files, [{ path: 'nested/b.txt', content: 'workspace content', bytes: 17 }]);
    });
}

test('directory enumeration remains anchored after the directory name is replaced by an outside symlink', async (t) => {
    const { root, outside } = await fixture(t);
    let nestedDescriptor;
    intercept(t, 'open', async (open, path, ...options) => {
        const handle = await open(path, ...options);

        if (path.endsWith('/nested')) {
            nestedDescriptor = `/proc/self/fd/${handle.fd}`;
        }

        return handle;
    });
    let replaced = false;
    intercept(t, 'opendir', async (opendir, path, ...options) => {
        if (path === nestedDescriptor || path === join(root, 'nested')) {
            replaced = true;
            await fs.rename(join(root, 'nested'), join(root, 'original'));
            await fs.symlink(outside, join(root, 'nested'));
        }

        return opendir(path, ...options);
    });
    const snapshot = await collectFileContext(root, [join(root, 'nested')]);
    assert.equal(replaced, true);
    assert.deepEqual(snapshot.files, [{ path: 'nested/b.txt', content: 'workspace content', bytes: 17 }]);
});

test('a leaf replaced by a symlink at open fails without reading its target and closes directory handles', async (t) => {
    const { root, outside } = await fixture(t);
    const handles = [];
    intercept(t, 'open', async (open, path, ...options) => {
        if (path.endsWith('/b.txt')) {
            await fs.rm(join(root, 'nested/b.txt'));
            await fs.symlink(join(outside, 'b.txt'), join(root, 'nested/b.txt'));
        }

        const handle = await open(path, ...options);
        handles.push(handle);

        return handle;
    });
    await assert.rejects(collectFileContext(root, [join(root, 'nested/b.txt')]), { code: 'ELOOP' });
    assert.ok(handles.length >= 2);
    assert.ok(
        handles.every((handle) => handle.fd === -1),
        'all retained anchors must close on failure',
    );
});

test('nonblocking descriptor validation excludes FIFOs instead of hanging on a read', { timeout: 10000 }, async (t) => {
    const { root } = await fixture(t);
    // Linux collection uses the system FIFO constructor only to arrange this real-filesystem fixture.
    // eslint-disable-next-line sonarjs/no-os-command-from-path
    execFileSync('mkfifo', [join(root, 'pipe')]);
    const snapshot = await collectFileContext(root, [root]);
    assert.deepEqual(snapshot.files, [{ path: 'nested/b.txt', content: 'workspace content', bytes: 17 }]);
    assert.deepEqual(snapshot.excluded, [{ path: 'pipe', reason: 'Not a regular file' }]);
});

test('no-follow listing reports dangling and directory symlinks without hiding regular files', async (t) => {
    const { root, outside } = await fixture(t);
    await fs.symlink(join(outside, 'missing'), join(root, 'dangling'));
    await fs.symlink(outside, join(root, 'linked-directory'));
    const entries = listDirectory(root, false);
    assert.deepEqual(
        entries.map(({ name, type, symlink }) => ({ name, type, symlink })),
        [
            { name: 'nested', type: 'directory', symlink: undefined },
            { name: 'dangling', type: 'file', symlink: true },
            { name: 'linked-directory', type: 'file', symlink: true },
        ],
    );
    await fs.rm(join(root, 'dangling'));
    assert.equal(listDirectory(root).find((entry) => entry.name === 'linked-directory').type, 'directory');
});

for (const boundary of ['count', 'bytes']) {
    test(`binary and invalid UTF-8 exclusions do not exceed the aggregate ${boundary} limit`, async (t) => {
        const { root } = await fixture(t);
        await fs.rm(join(root, 'nested'), { recursive: true });
        const count = boundary === 'count' ? 100 : 4;
        const size = boundary === 'count' ? 1 : 256 * 1024;

        for (let index = 0; index < count; index++) {
            await fs.writeFile(join(root, `a-${String(index).padStart(3, '0')}.txt`), 'x'.repeat(size));
        }

        await fs.writeFile(join(root, 'y-binary'), Buffer.from([0, 1]));
        await fs.writeFile(join(root, 'z-invalid'), Buffer.from([0xff]));
        const snapshot = await collectFileContext(root, [root]);
        assert.equal(snapshot.files.length, count);
        assert.equal(snapshot.bytes, count * size);
        assert.deepEqual(snapshot.excluded, [
            { path: 'y-binary', reason: 'Binary content' },
            { path: 'z-invalid', reason: 'Invalid UTF-8 / unsupported encoding' },
        ]);
        await fs.writeFile(join(root, 'z-valid'), 'x');
        await assert.rejects(collectFileContext(root, [root]), { status: 413 });
    });
}
