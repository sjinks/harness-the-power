import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { TMP_ROOT, runScratchRequest } from '../dist/runtime/docker-scratch/helper.js';

// All mounts made by this optional test are private to a new, unprivileged
// user/mount namespace. They disappear with the worker; never mount host paths.
function command(program, args) {
    const result = spawnSync(program, args, { encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
}

async function withHook(method, hook, operation) {
    const original = fs[method];
    fs[method] = (...args) => hook(original, args);
    syncBuiltinESMExports();

    try {
        return await operation();
    } finally {
        fs[method] = original;
        syncBuiltinESMExports();
    }
}

// The disposable user namespace may inherit a locked /tmp mount. Relocate
// only the fixture's initial root lookup and the corresponding mountpoint
// labels; the helper still authenticates real procfs, root/leaf descriptors,
// mount IDs, and actual nested/stacked/propagated mount records.
function relocatedMountInfo(mountInfo, replica) {
    return mountInfo
        .trim()
        .split('\n')
        .map((line) => line.split(' '))
        .filter((fields) => fields[4] !== TMP_ROOT && !fields[4]?.startsWith(`${TMP_ROOT}/`))
        .map((fields) => {
            if (fields[4] === replica || fields[4]?.startsWith(`${replica}/`)) {
                fields[4] = `${TMP_ROOT}${fields[4].slice(replica.length)}`;
            }

            return fields.join(' ');
        })
        .join('\n');
}

function authenticatedRequest(replica, operation, path, options = {}) {
    return withHook(
        'open',
        (original, args) => original(args[0] === TMP_ROOT ? replica : args[0], ...args.slice(1)),
        () =>
            withHook(
                'readFile',
                async (original, args) => {
                    const result = await original(...args);

                    return args[0] === '/proc/self/mountinfo' ? relocatedMountInfo(result, replica) : result;
                },
                () => runScratchRequest({ operation, path, ...options, root: TMP_ROOT }, undefined, true),
            ),
    );
}

async function assertRejectedRoot(replica, reason) {
    let leafOpens = 0;
    const result = await withHook(
        'open',
        (original, args) => {
            if (String(args[0]).startsWith('/proc/self/fd/')) {
                leafOpens++;
            }

            return original(...args);
        },
        () => authenticatedRequest(replica, 'read', 'victim'),
    );

    assert.equal(result.ok, false);
    assert.equal(result.code, 'unsupported');
    assert.equal(result.reason, reason);
    assert.equal(leafOpens, 0, 'reject the root before any descriptor-relative leaf I/O');
}

async function mountId(path) {
    const fd = await fs.open(path, 0o10000000);

    try {
        const info = await fs.readFile(`/proc/self/fdinfo/${fd.fd}`, 'utf8');
        const id = /^mnt_id:\s*(\d+)$/mu.exec(info)?.[1];
        assert(id, 'actual kernel descriptor mount ID');

        return id;
    } finally {
        await fd.close();
    }
}

async function worker(base, parentMount, parentUser) {
    // Refuse accidental direct worker invocation in the caller's namespace.
    // The one-ID map confirms root is restricted to a single mapped user.
    assert.match(parentMount, /^mnt:\[\d+\]$/u);
    assert.match(parentUser, /^user:\[\d+\]$/u);
    assert.notEqual(await fs.readlink('/proc/self/ns/mnt'), parentMount);
    assert.notEqual(await fs.readlink('/proc/self/ns/user'), parentUser);
    assert.match((await fs.readFile('/proc/self/uid_map', 'utf8')).trim(), /^0\s+\d+\s+1$/u);
    assert.equal(await fs.realpath(base), base);
    assert.equal(dirname(base), process.cwd());
    assert(basename(base).startsWith('htp-mount-namespace-'));
    const backing = join(base, 'backing');
    const source = join(base, 'source');
    const replica = join(base, 'replica');
    await Promise.all([fs.mkdir(backing), fs.mkdir(source), fs.mkdir(replica)]);
    command('mount', ['-t', 'tmpfs', '-o', 'size=4m,nosuid,nodev', 'tmpfs', backing]);
    const volume = join(backing, 'volume');
    const outside = join(backing, 'outside');
    await Promise.all([fs.mkdir(volume), fs.mkdir(outside)]);
    command('mount', ['--bind', volume, source]);
    command('mount', ['--make-shared', source]);
    command('mount', ['--bind', source, replica]);
    command('mount', ['--make-slave', replica]);
    const victim = join(source, 'victim');
    const external = join(outside, 'victim');
    await fs.writeFile(victim, 'volume marker');
    await fs.writeFile(external, 'outside marker');
    assert.equal((await fs.stat(victim)).dev, (await fs.stat(external)).dev, 'same-device mount case');
    const mountInfo = await fs.readFile('/proc/self/mountinfo', 'utf8');
    const actualRoot = mountInfo.split('\n').find((line) => line.split(' ')[4] === replica);
    assert.match(actualRoot ?? '', / master:[1-9]\d* /u, 'actual incoming-only mount');
    const request = (operation, path, options = {}) => authenticatedRequest(replica, operation, path, options);
    const initial = await request('read', 'victim');
    assert.equal(initial.ok, true, 'production root authentication accepts incoming-only mount');
    assert.equal(Buffer.from(initial.data, 'base64').toString(), 'volume marker');
    await assertRejectedRoot(outside, 'root-mount-missing');
    const bindVictim = () => command('mount', ['--bind', external, victim]);
    const unbindVictim = () => command('umount', [victim]);

    // A pre-existing incoming mount is rejected by the root policy.
    bindVictim();
    await assertRejectedRoot(replica, 'nested-mount');
    unbindVictim();

    // Introduce a real mount after root verification, just before the O_PATH
    // metadata pin. Same st_dev, distinct mount ID; never open for I/O.
    let injected = false;
    const read = await withHook(
        'open',
        (original, args) => {
            if (!injected && String(args[0]).endsWith('/victim')) {
                injected = true;
                bindVictim();
            }

            return original(...args);
        },
        () => request('read', 'victim'),
    );

    assert(injected);
    assert.equal(read.code, 'permission');
    unbindVictim();

    // Even if propagation happens after leaf metadata/mtime checks, these
    // descriptor-relative kernel mutations cannot mutate the mounted target.
    for (const method of ['unlink', 'rename']) {
        injected = false;
        const mutation = await withHook(
            method,
            (original, args) => {
                const destination = method === 'rename' ? args[1] : args[0];

                if (!injected && String(destination).endsWith('/victim')) {
                    injected = true;
                    bindVictim();
                }

                return original(...args);
            },
            () =>
                method === 'rename'
                    ? request('write', 'victim', { content: Buffer.from('unsafe').toString('base64') })
                    : request('delete', 'victim'),
        );

        assert(injected);
        assert.equal(mutation.ok, false);
        assert.equal(await fs.readFile(external, 'utf8'), 'outside marker');
        unbindVictim();
        assert.equal(await fs.readFile(victim, 'utf8'), 'volume marker');
    }

    // New-file creation uses an exclusive link from a regular temp file.
    // An incoming mount on the destination must not be followed or replaced.
    const created = join(source, 'created');
    let propagatedMarker;
    let propagatedMount;
    let originalMount;
    injected = false;
    const create = await withHook(
        'link',
        async (original, args) => {
            if (!injected && String(args[1]).endsWith('/created')) {
                injected = true;
                await fs.writeFile(created, 'concurrent entry');
                command('mount', ['--bind', external, created]);
                const mounted = join(replica, 'created');
                propagatedMarker = await fs.readFile(mounted, 'utf8');
                propagatedMount = await mountId(mounted);
                originalMount = await mountId(replica);
            }

            return original(...args);
        },
        () => request('write', 'created', { content: Buffer.from('unsafe').toString('base64') }),
    );

    assert(injected);
    // Assert outside the helper so an assertion inside the hook cannot be
    // swallowed by the helper's normal error mapping.
    assert.equal(propagatedMarker, 'outside marker', 'mount really propagated before the exclusive link');
    assert(propagatedMount && originalMount);
    assert.notEqual(propagatedMount, originalMount, 'actual propagated destination mount');
    assert.equal(create.ok, false);
    assert.equal(await fs.readFile(external, 'utf8'), 'outside marker');
    command('umount', [created]);
    assert.equal(await fs.readFile(created, 'utf8'), 'concurrent entry');

    // Recursive creation tolerates EEXIST but must validate the existing
    // directory descriptor before then descending into it.
    const folder = join(source, 'folder');
    injected = false;
    const mkdir = await withHook(
        'mkdir',
        async (original, args) => {
            if (!injected && String(args[0]).endsWith('/folder')) {
                injected = true;
                await original(folder);
                command('mount', ['--bind', outside, folder]);
            }

            return original(...args);
        },
        () => request('mkdir', 'folder/new-child', { recursive: true }),
    );

    assert(injected);
    assert.equal(mkdir.code, 'permission');
    await assert.rejects(fs.stat(join(outside, 'new-child')), { code: 'ENOENT' });
    command('umount', [folder]);

    // Cover a parent directory after its descriptor is pinned. The child I/O
    // stays on the original mount, even though a path-based lookup crosses it.
    const parent = join(source, 'parent');
    await fs.mkdir(parent);
    await fs.writeFile(join(parent, 'child'), 'volume child');
    await fs.writeFile(join(outside, 'child'), 'outside child');
    injected = false;
    const child = await withHook(
        'open',
        (original, args) => {
            if (!injected && String(args[0]).endsWith('/child')) {
                injected = true;
                command('mount', ['--bind', outside, parent]);
            }

            return original(...args);
        },
        () => request('read', 'parent/child'),
    );

    assert(injected);
    assert.equal(child.ok, true);
    assert.equal(Buffer.from(child.data, 'base64').toString(), 'volume child');
    await assertRejectedRoot(replica, 'nested-mount');
    command('umount', [parent]);
    await assert.rejects(fs.rename(join(replica, 'victim'), join(outside, 'moved')), { code: 'EXDEV' });

    // Propagating a mount directly over the source creates a visible stack,
    // not a replacement that can masquerade as the original root.
    injected = false;
    const rootRace = await withHook(
        'open',
        (original, args) => {
            if (!injected && String(args[0]).endsWith('/victim')) {
                injected = true;
                command('mount', ['--bind', outside, source]);
            }

            return original(...args);
        },
        () => request('read', 'victim'),
    );

    assert(injected);
    assert.equal(rootRace.ok, true);
    assert.equal(Buffer.from(rootRace.data, 'base64').toString(), 'volume marker');
    await assertRejectedRoot(replica, 'root-mount-stacked');
    command('umount', [source]);
    command('mount', ['--make-shared', replica]);
    await assertRejectedRoot(replica, 'mount-shared-propagation');
}

if (process.argv[2] === '--worker') {
    await worker(process.argv[3], process.argv[4], process.argv[5]);
} else {
    test(
        'incoming-only propagation remains confined by real Linux mount descriptors',
        {
            skip:
                (process.platform !== 'linux' || process.env.HTP_TEST_MOUNT_NAMESPACE !== '1') &&
                'Requires user namespace and mount support (HTP_TEST_MOUNT_NAMESPACE=1)',
            timeout: 60_000,
        },
        async (t) => {
            const base = await fs.mkdtemp(join(process.cwd(), 'htp-mount-namespace-'));
            t.after(() => fs.rm(base, { recursive: true, force: true }));

            const result = spawnSync(
                '/usr/bin/unshare',
                [
                    '--user',
                    '--map-root-user',
                    '--mount',
                    '--propagation',
                    'private',
                    process.execPath,
                    process.argv[1],
                    '--worker',
                    base,
                    await fs.readlink('/proc/self/ns/mnt'),
                    await fs.readlink('/proc/self/ns/user'),
                ],
                { encoding: 'utf8', timeout: 50_000 },
            );

            assert.equal(result.status, 0, result.stderr || result.error?.message);
        },
    );
}
