import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fsPromises, {
    chmod,
    link,
    mkdir,
    mkdtemp,
    readFile,
    rm,
    stat as fileStat,
    symlink,
    writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Workspace, createWorkspaceTools } from '@mastra/core/workspace';
import { createDockerSandbox, dockerSandboxProfileSchema } from '../dist/runtime/docker-sandboxes.js';
import { DockerScratchFilesystem, hasPrivateTmpVolume } from '../dist/runtime/docker-scratch/filesystem.js';
import {
    MAX_FILE_BYTES,
    SCRATCH_ROOT,
    runScratchRequest,
    scratchMountProblem,
    verifiedScratchMount,
} from '../dist/runtime/docker-scratch/helper.js';
import { workspaceToolsConfig } from '../dist/runtime/tools.js';
import { WorkspaceFilesystem } from '../dist/runtime/workspace-filesystem.js';

async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'htp-docker-scratch-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const scratch = join(root, 'scratch');
    const project = join(root, 'project');
    await mkdir(scratch);
    await mkdir(project);

    return { root, scratch, project };
}

const request = (scratch, operation, path, options = {}) =>
    runScratchRequest({ operation, path, ...options }, scratch, false);
const encoded = (content) => Buffer.from(content).toString('base64');
const error = (code) => ({ ok: false, code, actualMtime: undefined });

test(
    'the container helper supports ordinary files with bounded operations, stale edits and no unsafe fallback',
    { skip: process.platform !== 'linux' },
    async (t) => {
        const { scratch, root } = await fixture(t);
        const outside = join(root, 'outside.txt');
        await writeFile(outside, 'outside marker');
        assert.deepEqual(await runScratchRequest({ operation: 'stat', path: '' }, scratch, true), error('unsupported'));
        assert.deepEqual(await request(scratch, 'write', 'nested/notes.txt', { content: encoded('first') }), {
            ok: true,
            data: null,
        });
        assert.deepEqual(await request(scratch, 'read', 'nested/notes.txt'), { ok: true, data: encoded('first') });
        const stat = await request(scratch, 'stat', 'nested/notes.txt');
        assert.equal(stat.data.size, 5);
        assert.equal(stat.data.type, 'file');
        assert.equal(
            (
                await request(scratch, 'write', 'nested/notes.txt', {
                    content: encoded('bad'),
                    expectedMtime: stat.data.modifiedAt - 1,
                })
            ).code,
            'stale',
        );
        assert.equal(
            (await request(scratch, 'write', 'nested/notes.txt', { content: encoded('bad'), overwrite: false })).code,
            'exists',
        );
        assert.equal(await readFile(join(scratch, 'nested', 'notes.txt'), 'utf8'), 'first');
        assert.deepEqual(await request(scratch, 'append', 'nested/notes.txt', { content: encoded(' second') }), {
            ok: true,
            data: null,
        });
        assert.equal(await readFile(join(scratch, 'nested', 'notes.txt'), 'utf8'), 'first second');
        const listed = await request(scratch, 'list', '', { recursive: true });
        assert.deepEqual(
            listed.data.map(({ name }) => name),
            ['nested', 'nested/notes.txt'],
        );
        await writeFile(join(scratch, 'big'), Buffer.alloc(MAX_FILE_BYTES + 1));
        assert.equal((await request(scratch, 'read', 'big')).code, 'limit');
        assert.equal(
            (await request(scratch, 'write', 'bad', { content: encoded(Buffer.alloc(MAX_FILE_BYTES + 1)) })).code,
            'limit',
        );
        assert.equal((await request(scratch, 'read', '../outside.txt')).code, 'permission');
        assert.equal((await request(scratch, 'write', '', { content: encoded('bad') })).code, 'permission');
        assert.equal((await request(scratch, 'rmdir', '', { recursive: true })).code, 'permission');
        assert.deepEqual(await request(scratch, 'rmdir', 'nested', { recursive: true }), { ok: true, data: null });
        assert.equal((await request(scratch, 'read', 'nested/notes.txt')).code, 'missing');
        assert.deepEqual(await request(scratch, 'rmdir', 'nested', { recursive: true, force: true }), {
            ok: true,
            data: null,
        });
        assert.equal(await readFile(outside, 'utf8'), 'outside marker');
    },
);

test(
    'links, hardlinks and special files fail closed without reading or mutating outside the scratch root',
    { skip: process.platform !== 'linux', timeout: 3000 },
    async (t) => {
        const { scratch, root } = await fixture(t);
        const outside = join(root, 'outside.txt');
        await writeFile(outside, 'outside marker');
        await symlink(outside, join(scratch, 'leaf'));
        await symlink(root, join(scratch, 'directory'));
        await symlink(join(root, 'missing'), join(scratch, 'dangling'));
        await link(outside, join(scratch, 'hardlink'));
        // The production mount is distinct tmpfs and cannot hardlink outside it;
        // this same-filesystem fixture deliberately exercises the leaf check too.
        assert.equal(spawnSync('/usr/bin/mkfifo', [join(scratch, 'fifo')]).status, 0);

        for (const path of ['leaf', 'directory/outside.txt', 'dangling', 'hardlink', 'fifo']) {
            assert.equal((await request(scratch, 'read', path)).code, 'permission', path);
            assert.equal((await request(scratch, 'write', path, { content: encoded('bad') })).code, 'permission', path);
            assert.equal((await request(scratch, 'delete', path)).code, 'permission', path);
        }

        assert.equal((await request(scratch, 'list', '')).code, 'permission');
        assert.equal(await readFile(outside, 'utf8'), 'outside marker');
        assert.equal(
            (await request(scratch, 'write', 'directory/new.txt', { content: encoded('bad') })).code,
            'permission',
        );
    },
);

test(
    'overwrites preserve ordinary mode bits despite the Docker shell umask',
    { skip: process.platform !== 'linux' },
    async (t) => {
        const { scratch } = await fixture(t);
        const file = join(scratch, 'mode.txt');
        await writeFile(file, 'original');
        await chmod(file, 0o664);
        const previousUmask = process.umask(0o077);

        try {
            assert.deepEqual(await request(scratch, 'write', 'mode.txt', { content: encoded('replacement') }), {
                ok: true,
                data: null,
            });
            assert.equal((await fileStat(file)).mode & 0o777, 0o664);
        } finally {
            process.umask(previousUmask);
        }
    },
);

test(
    'recursive listing fails on the internal depth limit instead of silently omitting leaves',
    { skip: process.platform !== 'linux' },
    async (t) => {
        const { scratch } = await fixture(t);
        const deep = join(scratch, ...Array.from({ length: 36 }, () => 'nested'));
        await mkdir(deep, { recursive: true });
        await writeFile(join(deep, 'leaf.txt'), 'deep marker');
        assert.equal((await request(scratch, 'list', '', { recursive: true })).code, 'limit');
        assert.equal((await request(scratch, 'list', '', { recursive: true, maxDepth: 40 })).code, 'limit');
        const shallow = await request(scratch, 'list', '', { recursive: true, maxDepth: 2 });
        assert.equal(shallow.ok, true);
        assert.equal(shallow.data.length, 3);
    },
);

function fakeSandbox(scratch, transform = (response) => response, beforeRequest = async () => {}) {
    const calls = [];
    let starts = 0;
    let releases = 0;
    const sandbox = {
        ensureRunning: async () => {
            starts += 1;
        },
        processes: {
            spawn: async (command, options) => {
                let requestData;
                assert.equal(options.stdinMode, 'pipe');
                const handle = {
                    pid: 'fixture',
                    exitCode: undefined,
                    sendStdin: async (data) => {
                        requestData = JSON.parse(data);
                        calls.push({ command, request: requestData });
                    },
                    wait: async () => {
                        await beforeRequest(requestData);
                        const response = transform(await runScratchRequest(requestData, scratch, false), requestData);
                        handle.exitCode = 0;

                        return { success: true, stdout: JSON.stringify(response) };
                    },
                    kill: async () => true,
                };

                return handle;
            },
            release: () => {
                releases += 1;
            },
        },
    };

    return { sandbox, calls, starts: () => starts, releases: () => releases };
}

test(
    'native operations serialize per exact sandbox identity and recheck permissions after queueing',
    { skip: process.platform !== 'linux' },
    async (t) => {
        const { scratch } = await fixture(t);
        const file = `${SCRATCH_ROOT}/notes.txt`;
        await writeFile(join(scratch, 'notes.txt'), 'start');
        let entered;
        let firstEntered = new Promise((resolve) => {
            entered = resolve;
        });
        let resume;
        let firstGate = new Promise((resolve) => {
            resume = resolve;
        });
        let block = true;
        const first = fakeSandbox(scratch, undefined, async (request) => {
            if (request.operation === 'append' && block) {
                block = false;
                entered();
                await firstGate;
            }
        });
        let enabled = true;
        const adapter = () => new DockerScratchFilesystem(first.sandbox, true, () => enabled);
        const a = adapter();
        const b = adapter();
        const firstAppend = a.appendFile(file, '-one');
        await firstEntered;
        const secondAppend = b.appendFile(file, '-two');
        await setImmediate();

        try {
            assert.equal(first.calls.length, 1, 'second adapter must wait for the same sandbox');
        } finally {
            resume();
        }

        await Promise.all([firstAppend, secondAppend]);
        assert.equal(await readFile(join(scratch, 'notes.txt'), 'utf8'), 'start-one-two');

        const denied = b.appendFile(file, '-denied');
        const denial = assert.rejects(denied, /enable temporary directory access/u);
        enabled = false;
        await denial;
        enabled = true;
        await assert.rejects(b.writeFile(file, 'stale', { overwrite: false }), { name: 'FileExistsError' });
        await b.appendFile(file, '-four');
        assert.equal(await readFile(join(scratch, 'notes.txt'), 'utf8'), 'start-one-two-four');

        block = true;
        firstEntered = new Promise((resolve) => {
            entered = resolve;
        });
        firstGate = new Promise((resolve) => {
            resume = resolve;
        });
        const active = a.appendFile(file, '-five');
        await firstEntered;
        const queued = b.appendFile(file, '-revoked');
        const revoked = assert.rejects(queued, /enable temporary directory access/u);
        b.revoke();
        resume();
        await Promise.all([active, revoked]);
        await adapter().appendFile(file, '-six');
        assert.equal(await readFile(join(scratch, 'notes.txt'), 'utf8'), 'start-one-two-four-five-six');
    },
);

test('SDK killed or timed-out results block native scratch until the sandbox is recreated', async () => {
    for (const metadata of [{ killed: true }, { timedOut: true }, { killed: true, timedOut: true }]) {
        let spawned = 0;
        let released = 0;
        const sandbox = {
            ensureRunning: async () => {},
            processes: {
                spawn: async () => {
                    spawned += 1;
                    const handle = {
                        pid: 'fixture',
                        exitCode: undefined,
                        sendStdin: async () => {},
                        wait: async () => {
                            handle.exitCode = 137;

                            return { success: false, exitCode: 137, stdout: '', ...metadata };
                        },
                        kill: async () => false,
                    };

                    return handle;
                },
                release: () => {
                    released += 1;
                },
            },
        };
        const makeAdapter = () => new DockerScratchFilesystem(sandbox, true, () => true);
        const first = makeAdapter();
        const second = makeAdapter();
        const path = `${SCRATCH_ROOT}/possibly-still-writing`;
        await assert.rejects(first.writeFile(path, 'first'), /termination could not be verified/u);
        await assert.rejects(second.writeFile(path, 'second'), /recreate the sandbox/iu);
        assert.equal(spawned, 1);
        assert.equal(released, 1);
    }
});

test(
    'native workspace tools route scratch to the selected sandbox, not the host, and respect live revocation',
    { skip: process.platform !== 'linux' },
    async (t) => {
        const { root, scratch, project } = await fixture(t);
        const first = fakeSandbox(scratch);
        const otherScratch = join(root, 'other-scratch');
        await mkdir(otherScratch);
        const other = fakeSandbox(otherScratch);
        let enabled = false;
        const makeWorkspace = (sandbox) =>
            new Workspace({
                filesystem: new WorkspaceFilesystem(
                    project,
                    () => [],
                    '/workspace',
                    new DockerScratchFilesystem(sandbox, true, () => enabled),
                ),
                tools: workspaceToolsConfig(),
            });
        const workspace = makeWorkspace(first.sandbox);
        const otherWorkspace = makeWorkspace(other.sandbox);
        const tools = await createWorkspaceTools(workspace);
        const otherTools = await createWorkspaceTools(otherWorkspace);
        const context = { workspace };
        const file = `${SCRATCH_ROOT}/notes.txt`;
        const marker = "unique 'shell-sensitive' $(echo not-a-command)";

        await assert.rejects(tools.view.execute({ path: file }, context), /enable temporary directory access/u);
        assert.equal(first.starts(), 0);
        enabled = true;
        await writeFile(join(scratch, 'notes.txt'), marker);
        assert.match(await tools.view.execute({ path: file }, context), /shell-sensitive/u);
        assert.equal(
            await tools.write_file.execute({ path: file, content: marker }, context),
            `Wrote ${Buffer.byteLength(marker)} bytes to ${file}`,
        );
        assert.match(
            await tools.edit_file.execute({ path: file, old_string: 'shell-sensitive', new_string: 'edited' }, context),
            /Replaced 1 occurrence/u,
        );
        assert.match(await tools.view.execute({ path: file }, context), /edited/u);
        assert.match(await tools.find_files.execute({ path: SCRATCH_ROOT }, context), /notes\.txt/u);
        assert.match(await tools.search_content.execute({ path: SCRATCH_ROOT, pattern: 'edited' }, context), /edited/u);
        assert.match(await tools.file_info.execute({ path: file }, context), /Type: file/u);
        await assert.rejects(otherTools.view.execute({ path: file }, { workspace: otherWorkspace }), {
            name: 'FileNotFoundError',
        });
        assert.equal(
            first.calls.every(({ command }) => !command.includes(marker)),
            true,
            'user payload must never enter the command string',
        );
        assert.equal(first.releases(), first.calls.length);
        await assert.rejects(
            tools.view.execute({ path: `${SCRATCH_ROOT}/../workspace/notes.txt` }, context),
            /canonical path/u,
        );
        assert.throws(() => workspace.filesystem.resolveAbsolutePath(file), /language servers are unavailable/u);
        let languageServerCalls = 0;
        t.mock.getter(workspace, 'lsp', () => ({
            root: project,
            prepareQuery: async () => {
                languageServerCalls += 1;

                return null;
            },
            getDiagnostics: async () => {
                languageServerCalls += 1;

                return [];
            },
        }));
        const languageTools = await createWorkspaceTools(workspace);
        await assert.rejects(
            languageTools.lsp_inspect.execute({ path: file, line: 1, match: '<<<edited' }, context),
            /language servers are unavailable/u,
        );
        await languageTools.write_file.execute({ path: file, content: 'edited again' }, context);
        assert.equal(languageServerCalls, 0);
        assert.match(
            await tools.write_file.execute({ path: '/workspace/project.txt', content: 'project marker' }, context),
            /Wrote 14 bytes to \/workspace\/project.txt/u,
        );
        assert.equal(await readFile(join(project, 'project.txt'), 'utf8'), 'project marker');
        await assert.rejects(tools.view.execute({ path: join(root, 'not-granted') }, context), {
            name: 'PermissionError',
        });
        enabled = false;
        const count = first.starts();
        await assert.rejects(tools.view.execute({ path: file }, context), /enable temporary directory access/u);
        assert.equal(first.starts(), count);
        enabled = true;
        assert.match(await tools.view.execute({ path: file }, context), /edited/u);
        workspace.filesystem.revokeDockerScratch();
        await assert.rejects(tools.view.execute({ path: file }, context), { name: 'PermissionError' });
    },
);

test(
    'the shipped helper receives newline-framed JSON over stdin in a real Node subprocess',
    { skip: process.platform !== 'linux' },
    async () => {
        const source = await readFile(new URL('../dist/runtime/docker-scratch/helper.js', import.meta.url), 'utf8');
        const result = spawnSync(
            process.execPath,
            ['--input-type=module', '-e', source, '--', '--htp-scratch-helper'],
            {
                input: JSON.stringify({ operation: 'read', path: '../invalid' }) + '\n',
                encoding: 'utf8',
                timeout: 3000,
            },
        );

        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), { ok: false, code: 'permission' });
    },
);

test('scratch TMPDIR default never overwrites an explicit profile value', async (t) => {
    const { project } = await fixture(t);
    const profile = { id: 'fixture', name: 'fixture', image: 'node:24-bookworm-slim', env: {}, mounts: [] };
    const defaultDisabled = createDockerSandbox(project, profile, false);
    const defaultEnabled = createDockerSandbox(project, profile, true);
    const explicit = createDockerSandbox(project, { ...profile, env: { TMPDIR: '/tmp' } }, true);

    assert.equal(defaultDisabled.getEnv().TMPDIR, undefined);
    assert.equal(defaultEnabled.getEnv().TMPDIR, SCRATCH_ROOT);
    assert.equal(explicit.getEnv().TMPDIR, '/tmp');
    assert.equal(explicit.scratchProvisioned, true);
    assert.equal(explicit.status, 'pending');
});

test('profiles with scratch or procfs mount conflicts keep their commands but cannot provision scratch', async (t) => {
    const { project, root } = await fixture(t);
    const profile = {
        id: 'fixture',
        name: 'fixture',
        image: 'node:22-slim',
        env: { TMPDIR: '/custom-tmp' },
        mounts: [],
    };

    for (const target of ['/proc', '/proc/self/fd', SCRATCH_ROOT, `${SCRATCH_ROOT}/nested`]) {
        const sandbox = createDockerSandbox(project, {
            ...profile,
            mounts: [{ source: root, target, readOnly: true }],
        });

        assert.equal(sandbox.scratchProvisioned, false);
        const scratch = new DockerScratchFilesystem(sandbox, sandbox.scratchProvisioned, () => true);
        await assert.rejects(scratch.readFile(`${SCRATCH_ROOT}/file`), /reserved mount/u);
        assert.equal(sandbox.status, 'pending', 'a denied scratch path does not start the sandbox');
    }
});

test(
    'a corrupt container listing cannot inject an escaping host path into subsequent native operations',
    { skip: process.platform !== 'linux' },
    async (t) => {
        const { scratch } = await fixture(t);
        const { sandbox } = fakeSandbox(scratch, (_response, input) => ({
            ok: true,
            data: input.operation === 'list' ? [{ name: '../host-project', type: 'directory' }] : null,
        }));
        const filesystem = new DockerScratchFilesystem(sandbox, true, () => true);
        await assert.rejects(filesystem.readdir(SCRATCH_ROOT), /invalid response/u);
    },
);

/* eslint-disable sonarjs/publicly-writable-directories -- Literal /tmp values are only synthetic mount metadata and mocked container paths. */
const privateTmpInspect = () => ({
    HostConfig: {
        Privileged: false,
        CapDrop: ['SYS_ADMIN'],
        CapAdd: null,
        SecurityOpt: ['no-new-privileges:true'],
        Mounts: [{ Type: 'volume', Target: '/tmp', Source: '' }],
    },
    Mounts: [
        { Type: 'volume', Destination: '/tmp', Driver: 'local', Name: 'unique-fixture', RW: true },
        { Type: 'bind', Destination: '/workspace', RW: true },
    ],
});

test('private /tmp volume requires exact anonymous local Docker mount without overlapping binds or elevated capabilities', () => {
    assert.equal(hasPrivateTmpVolume(privateTmpInspect()), true);

    for (const change of [
        (config) => {
            config.HostConfig.Privileged = true;
        },
        (config) => {
            config.HostConfig.CapAdd = ['SYS_ADMIN'];
        },
        (config) => {
            config.HostConfig.CapDrop = [];
        },
        (config) => {
            config.HostConfig.SecurityOpt = [];
        },
        (config) => {
            config.HostConfig.SecurityOpt.push('no-new-privileges:false');
        },
        (config) => {
            config.HostConfig.Mounts[0].Source = 'named';
        },
        (config) => {
            config.HostConfig.Mounts[0].Type = 'bind';
        },
        (config) => {
            config.HostConfig.Mounts[0].VolumeOptions = { NoCopy: true };
        },
        (config) => {
            config.HostConfig.Mounts[0].VolumeOptions = { DriverConfig: { Name: 'local' } };
        },
        (config) => {
            config.Mounts[0].Type = 'bind';
        },
        (config) => {
            config.Mounts[0].Driver = 'network';
        },
        (config) => {
            config.Mounts[0].RW = false;
        },
        (config) => {
            config.Mounts[0].Name = '';
        },
        (config) => {
            config.Mounts.push({ Type: 'bind', Destination: '/tmp/nested', RW: true });
        },
        (config) => {
            config.Mounts.push({ Type: 'bind', Destination: '/proc/self', RW: true });
        },
        (config) => {
            config.Mounts.push({ Type: 'bind', Destination: '/tmp', RW: true });
        },
        (config) => {
            config.Mounts = [];
        },
    ]) {
        const config = privateTmpInspect();
        change(config);
        assert.equal(hasPrivateTmpVolume(config), false);
    }

    assert.equal(hasPrivateTmpVolume(undefined), false);
});

test('container helper rejects rootfs /tmp, wrong descriptor mount, stacked mounts and same-device nested mounts', () => {
    const root = '10 1 0:20 / / rw - overlay overlay rw';
    const tmp = '20 10 0:20 /var/lib/docker/volumes/fixture/_data /tmp rw - ext4 /dev/sda rw';
    const fdInfo = 'pos:\t0\nflags:\t0100000\nmnt_id:\t20\n';
    const valid = `${root}\n${tmp}\n`;
    assert.equal(verifiedScratchMount(valid, fdInfo, '/tmp'), true);
    assert.equal(verifiedScratchMount(root, fdInfo, '/tmp'), false);
    assert.equal(verifiedScratchMount(valid, fdInfo.replace('20', '10'), '/tmp'), false);
    assert.equal(
        verifiedScratchMount(`${valid}21 20 0:20 /outside /tmp/nested rw - ext4 /dev/sda rw\n`, fdInfo, '/tmp'),
        false,
    );
    assert.equal(
        verifiedScratchMount(`${valid}21 20 0:20 /outside /tmp rw - ext4 /dev/sda rw\n`, fdInfo, '/tmp'),
        false,
    );
    assert.equal(verifiedScratchMount(valid.replace('rw - ext4', 'rw shared:4 - ext4'), fdInfo, '/tmp'), false);
    assert.equal(verifiedScratchMount(valid.replace('rw - ext4', 'rw master:4 - ext4'), fdInfo, '/tmp'), true);
    assert.equal(
        verifiedScratchMount(valid.replace('rw - ext4', 'rw master:4 propagate_from:2 - ext4'), fdInfo, '/tmp'),
        true,
    );
    assert.equal(
        verifiedScratchMount(valid.replace('rw - ext4', 'rw master:4 shared:5 - ext4'), fdInfo, '/tmp'),
        false,
    );
    assert.equal(verifiedScratchMount(valid.replace('rw - ext4', 'rw propagate_from:2 - ext4'), fdInfo, '/tmp'), false);
    assert.equal(
        verifiedScratchMount(valid.replace('rw - ext4', 'rw master:4 master:5 - ext4'), fdInfo, '/tmp'),
        false,
    );
    assert.equal(verifiedScratchMount(valid.replace('rw - ext4', 'ro - ext4'), fdInfo, '/tmp'), false);
    const scratch = `${root}\n20 10 0:23 / /htp-scratch rw,nosuid,nodev,noexec - tmpfs tmpfs rw\n`;
    assert.equal(verifiedScratchMount(scratch, fdInfo, '/htp-scratch'), true);
    assert.equal(verifiedScratchMount(scratch.replace(',noexec', ''), fdInfo, '/htp-scratch'), false);
    assert.equal(verifiedScratchMount(scratch.replace(' - tmpfs', ' master:4 - tmpfs'), fdInfo, '/htp-scratch'), false);
});

test('profile opt-in keeps explicit TMPDIR and rejects conflicts without changing legacy profiles', async (t) => {
    const { project, root } = await fixture(t);
    const profile = {
        id: '00000000-0000-4000-8000-000000000001',
        name: 'fixture',
        image: 'node:24-bookworm-slim',
        env: {},
        mounts: [],
    };

    assert.equal(createDockerSandbox(project, profile, true).privateTmpProvisioned, false);
    assert.equal(
        createDockerSandbox(project, { ...profile, privateTmpVolume: false }, true).getEnv().TMPDIR,
        SCRATCH_ROOT,
    );
    const enabled = { ...profile, privateTmpVolume: true };
    assert.equal(createDockerSandbox(project, enabled, true).privateTmpProvisioned, true);
    assert.equal(createDockerSandbox(project, enabled, true).getEnv().TMPDIR, undefined);
    assert.equal(
        createDockerSandbox(project, { ...enabled, env: { TMPDIR: '/custom' } }, true).getEnv().TMPDIR,
        '/custom',
    );

    for (const target of ['/tmp', '/tmp/nested', '/proc', '/proc/self']) {
        const mount = { source: root, target, readOnly: false };
        assert.equal(dockerSandboxProfileSchema.safeParse({ ...profile, mounts: [mount] }).success, true);
        assert.equal(dockerSandboxProfileSchema.safeParse({ ...enabled, mounts: [mount] }).success, false);
        assert.throws(() => createDockerSandbox(project, { ...enabled, mounts: [mount] }), /conflicts/u);
    }
});

test(
    'native /tmp tooling checks actual Docker identity and live permission, never host fallback',
    { skip: process.platform !== 'linux' },
    async (t) => {
        const { root, scratch, project } = await fixture(t);
        const { sandbox, calls } = fakeSandbox(scratch);
        let inspect = privateTmpInspect();
        let approval = false;
        sandbox.container = { inspect: async () => inspect };
        const fs = new WorkspaceFilesystem(
            project,
            () => [{ path: root, access: 'write' }],
            '/workspace',
            new DockerScratchFilesystem(sandbox, true, () => approval, true),
        );
        const workspace = new Workspace({ filesystem: fs, tools: workspaceToolsConfig() });
        const tools = await createWorkspaceTools(workspace);
        const ctx = { workspace };
        const file = '/tmp/notes.txt';
        await writeFile(join(scratch, 'notes.txt'), 'literal command marker');
        await assert.rejects(tools.view.execute({ path: file }, ctx), /enable temporary/u);
        assert.equal(calls.length, 0);
        approval = true;
        assert.match(await tools.view.execute({ path: file }, ctx), /literal command marker/u);
        assert.equal(calls[0].request.root, '/tmp');
        assert.match(
            await tools.edit_file.execute(
                { path: file, old_string: 'literal command marker', new_string: 'native edit' },
                ctx,
            ),
            /Replaced 1 occurrence/u,
        );
        assert.equal(await readFile(join(scratch, 'notes.txt'), 'utf8'), 'native edit');
        assert.equal(
            await tools.write_file.execute({ path: file, content: 'new' }, ctx),
            'Wrote 3 bytes to /tmp/notes.txt',
        );

        // Distinct same-path markers prove an explicit host grant does not
        // reroute requests for the private container /tmp namespace.
        if (root.startsWith('/tmp/')) {
            const hostFile = join(root, 'collision');
            const containerFolder = join(scratch, root.slice('/tmp/'.length));
            await mkdir(containerFolder, { recursive: true });
            await writeFile(hostFile, 'host marker');
            await writeFile(join(containerFolder, 'collision'), 'container marker');
            assert.match(await tools.view.execute({ path: hostFile }, ctx), /container marker/u);
            await tools.write_file.execute({ path: hostFile, content: 'container updated' }, ctx);
            assert.equal(await readFile(hostFile, 'utf8'), 'host marker');
            assert.equal(await readFile(join(containerFolder, 'collision'), 'utf8'), 'container updated');
        }

        assert.throws(() => fs.resolveAbsolutePath(file), /language servers are unavailable/u);
        await assert.rejects(tools.view.execute({ path: '/tmp/../workspace/marker' }, ctx), /canonical path/u);
        inspect = undefined;
        const prior = calls.length;
        await assert.rejects(tools.view.execute({ path: file }, ctx), /could not verify/u);
        assert.equal(calls.length, prior);
        inspect = privateTmpInspect();
        approval = false;
        await assert.rejects(tools.view.execute({ path: file }, ctx), /enable temporary/u);
        assert.equal(calls.length, prior);
    },
);

/* eslint-enable sonarjs/publicly-writable-directories */

test(
    'a special-file substitution after metadata validation is pinned without an I/O open',
    { skip: process.platform !== 'linux' },
    async (t) => {
        const { scratch } = await fixture(t);
        const victim = join(scratch, 'victim');
        await writeFile(victim, 'ordinary');
        const originalOpen = fsPromises.open;
        let leafOpens = 0;
        const flags = [];
        t.mock.method(fsPromises, 'open', async (path, mode, ...rest) => {
            if (String(path).endsWith('/victim')) {
                flags.push(mode);

                if (++leafOpens === 2) {
                    await rm(victim);
                    // eslint-disable-next-line sonarjs/no-os-command-from-path
                    const result = spawnSync('mkfifo', [victim], { encoding: 'utf8' });
                    assert.equal(result.status, 0, result.stderr);
                }
            }

            return originalOpen(path, mode, ...rest);
        });
        syncBuiltinESMExports();

        try {
            assert.equal((await request(scratch, 'read', 'victim')).code, 'permission');
            assert.equal(leafOpens, 2);
            // Linux O_PATH: neither open can activate a device or FIFO.
            assert(flags.every((value) => (value & 0o10000000) !== 0));
            assert.equal((await fileStat(victim)).isFIFO(), true);
        } finally {
            t.mock.restoreAll();
            syncBuiltinESMExports();
        }
    },
);

test(
    'a descriptor on a mismatched mount is rejected even when inode and device match',
    { skip: process.platform !== 'linux' },
    async (t) => {
        const { scratch } = await fixture(t);
        await writeFile(join(scratch, 'marker'), 'unchanged');
        const originalOpen = fsPromises.open;
        const originalRead = fsPromises.readFile;
        let leafFd;
        t.mock.method(fsPromises, 'open', async (path, ...args) => {
            const handle = await originalOpen(path, ...args);
            if (String(path).endsWith('/marker')) leafFd = handle.fd;

            return handle;
        });
        t.mock.method(fsPromises, 'readFile', async (path, ...args) => {
            const result = await originalRead(path, ...args);

            if (leafFd !== undefined && path === `/proc/self/fdinfo/${leafFd}`) {
                return String(result).replace(/^mnt_id:\s*\d+$/mu, 'mnt_id:\t999999999');
            }

            return result;
        });
        syncBuiltinESMExports();

        try {
            assert.equal((await request(scratch, 'read', 'marker')).code, 'permission');
            assert.equal(await readFile(join(scratch, 'marker'), 'utf8'), 'unchanged');
        } finally {
            t.mock.restoreAll();
            syncBuiltinESMExports();
        }
    },
);

/* eslint-disable sonarjs/publicly-writable-directories -- Literal /tmp paths are synthetic Docker metadata and mocked container requests. */
test(
    'stalled Docker volume inspect is cancelled and releases the shared queue for legacy scratch',
    { skip: process.platform !== 'linux' },
    async (t) => {
        const { scratch } = await fixture(t);
        const { sandbox, calls } = fakeSandbox(scratch);
        await writeFile(join(scratch, 'marker'), 'legacy marker');
        let startInspection;
        const started = new Promise((resolve) => {
            startInspection = resolve;
        });
        let finishInspection;
        let abortSignal;
        sandbox.container = {
            inspect: (options) => {
                abortSignal = options.abortSignal;
                startInspection();

                // Intentionally ignore cancellation: the queue must still make progress.
                return new Promise((resolve) => {
                    finishInspection = resolve;
                });
            },
        };
        const filesystem = new DockerScratchFilesystem(sandbox, true, () => true, true);
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const stalled = filesystem.readFile('/tmp/marker', { encoding: 'utf8' });
        const denied = assert.rejects(stalled, /volume inspection timed out/u);
        await started;
        const queued = filesystem.readFile(`${SCRATCH_ROOT}/marker`, { encoding: 'utf8' });
        assert.equal(calls.length, 0);
        t.mock.timers.tick(5_000);
        await denied;
        assert.equal(abortSignal.aborted, true);
        assert.equal(await queued, 'legacy marker');
        assert.equal(calls.length, 1);
        assert.equal(calls[0].request.root, SCRATCH_ROOT);
        // A late valid result cannot launch a private /tmp helper after timeout.
        finishInspection(privateTmpInspect());
        await setImmediate();
        assert.equal(calls.length, 1);
    },
);

test('mount verification returns specific fixed diagnostic codes without exposing mount paths', () => {
    const root = '10 1 0:20 / / rw - overlay overlay rw';
    const tmp = '20 10 0:20 /secret-fixture-host-path /tmp rw - ext4 /dev/sda rw';
    const fdInfo = 'pos:\t0\nflags:\t0100000\nmnt_id:\t20\n';
    const valid = `${root}\n${tmp}\n`;
    assert.equal(scratchMountProblem(valid, fdInfo, '/tmp'), undefined);
    assert.equal(scratchMountProblem(valid, '', '/tmp'), 'descriptor-mount-id-missing');
    assert.equal(scratchMountProblem(root, fdInfo, '/tmp'), 'root-mount-missing');
    assert.equal(scratchMountProblem(valid, fdInfo.replace('20', '10'), '/tmp'), 'root-mount-id-mismatch');
    assert.equal(
        scratchMountProblem(
            `${valid}21 20 0:20 /secret-fixture-host-path /tmp/nested rw - ext4 /dev/sda rw\n`,
            fdInfo,
            '/tmp',
        ),
        'nested-mount',
    );
    assert.equal(
        scratchMountProblem(
            `${valid}21 20 0:20 /secret-fixture-host-path /tmp rw - ext4 /dev/sda rw\n`,
            fdInfo,
            '/tmp',
        ),
        'root-mount-stacked',
    );
    assert.equal(scratchMountProblem(valid.replace('rw - ext4', 'rw master:42 - ext4'), fdInfo, '/tmp'), undefined);
    assert.equal(scratchMountProblem(valid.replace('rw - ext4', 'ro - ext4'), fdInfo, '/tmp'), 'mount-read-only');
});

/* eslint-enable sonarjs/publicly-writable-directories */

test(
    'native helper mount rejection exposes only validated fixed diagnostic reasons',
    { skip: process.platform !== 'linux' },
    async (t) => {
        const { scratch } = await fixture(t);
        const { sandbox } = fakeSandbox(scratch, () => ({
            ok: false,
            code: 'unsupported',
            reason: 'mount-propagation',
        }));
        const filesystem = new DockerScratchFilesystem(sandbox, true, () => true);
        await assert.rejects(filesystem.stat(SCRATCH_ROOT), /verified private scratch mount \(mount-propagation\)/u);
        const invalid = fakeSandbox(scratch, () => ({
            ok: false,
            code: 'unsupported',
            reason: '/secret-fixture-path',
        }));
        const denied = new DockerScratchFilesystem(invalid.sandbox, true, () => true);
        await assert.rejects(denied.stat(SCRATCH_ROOT), /invalid response/u);
    },
);
