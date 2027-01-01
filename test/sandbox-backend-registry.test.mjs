import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { Workspace, createWorkspaceTools } from '@mastra/core/workspace';
import { z } from 'zod';
import { createBuiltinSandboxBackends } from '../dist/runtime/sandbox-backends/builtins.js';
import { localSandboxBackend } from '../dist/runtime/sandbox-backends/local.js';
import { SandboxBackendRegistry, defineSandboxBackend } from '../dist/runtime/sandbox-backends/registry.js';
import { workspaceToolsConfig } from '../dist/runtime/tools.js';

const context = {
    workspacePath: '/fixture',
    owner: { kind: 'chat', threadId: 'fixture-chat' },
    localEnvironment: {},
    externalFolders: assert.fail,
    temporaryAccessEnabled: assert.fail,
};

function mockBinding() {
    return {
        sandbox: {
            id: 'fixture-sandbox',
            executeCommand: assert.fail,
            processes: { spawn: assert.fail, get: assert.fail, kill: assert.fail },
        },
        filesystem: { id: 'fixture-filesystem' },
        filePolicy: { isolation: 'isolated', temporaryAccess: 'none', hostLsp: 'unavailable' },
        revoke: assert.fail,
        dispose: assert.fail,
    };
}

test('sandbox backend registration validates unique namespaced IDs without constructing a sandbox', () => {
    const backend = defineSandboxBackend({
        id: 'htp.fixture',
        configSchema: z.undefined(),
        create: assert.fail,
    });

    assert.throws(() => new SandboxBackendRegistry([backend, backend]), /Duplicate sandbox backend ID/u);

    for (const id of ['', 'fixture', 'htp..fixture', 'htp.fixture\n', 'htp.fixture\u0000']) {
        assert.throws(() => new SandboxBackendRegistry([{ ...backend, id }]), /Invalid sandbox backend ID/u);
    }

    const registry = new SandboxBackendRegistry([backend]);

    assert.equal(registry.parseConfig('htp.fixture', undefined), undefined);
});

test('backend-specific schemas normalize and validate both saved config and construction inputs', () => {
    const binding = mockBinding();
    const calls = [];
    const backend = defineSandboxBackend({
        id: 'htp.fixture',
        configSchema: z.strictObject({ image: z.string().trim().min(1), limit: z.number().int().positive() }),
        create: (ownerContext, config) => {
            calls.push({ ownerContext, config });

            return binding;
        },
    });
    const registry = new SandboxBackendRegistry([backend]);

    for (const invalid of [
        null,
        {},
        { image: ' ', limit: 1 },
        { image: 'demo', limit: 0 },
        { image: 'demo', limit: 2, unknown: true },
    ]) {
        assert.throws(() => registry.parseConfig('htp.fixture', invalid));
        assert.throws(() => registry.create('htp.fixture', context, invalid));
    }

    assert.deepEqual(calls, []);
    const config = { image: ' demo ', limit: 2 };
    assert.deepEqual(registry.parseConfig('htp.fixture', config), { image: 'demo', limit: 2 });
    assert.deepEqual(calls, []);
    assert.equal(registry.create('htp.fixture', context, config), binding);
    assert.deepEqual(calls, [{ ownerContext: context, config: { image: 'demo', limit: 2 } }]);
});

test('a missing, unavailable or incomplete sandbox never falls back to local execution', () => {
    const local = { ...localSandboxBackend, create: assert.fail };
    const unavailable = defineSandboxBackend({
        id: 'htp.unavailable',
        configSchema: z.undefined(),
        create: () => {
            throw new Error('Backend unavailable');
        },
    });
    const incomplete = defineSandboxBackend({
        id: 'htp.incomplete',
        configSchema: z.undefined(),
        create: () => ({
            ...mockBinding(),
            sandbox: { id: 'incomplete', executeCommand: assert.fail },
        }),
    });
    const registry = new SandboxBackendRegistry([local, unavailable, incomplete]);

    assert.throws(() => registry.parseConfig('htp.missing', undefined), /Sandbox backend .* is unavailable/u);
    assert.throws(() => registry.create('htp.missing', context, undefined), /Sandbox backend .* is unavailable/u);
    assert.throws(() => registry.create('htp.unavailable', context, undefined), /Backend unavailable/u);
    assert.throws(
        () => registry.create('htp.incomplete', context, undefined),
        /must support commands and managed processes/u,
    );

    for (const missing of ['spawn', 'get', 'kill']) {
        const binding = mockBinding();
        binding.sandbox.processes[missing] = {};

        const partial = new SandboxBackendRegistry([
            defineSandboxBackend({ id: 'htp.partial', configSchema: z.undefined(), create: () => binding }),
        ]);

        assert.throws(
            () => partial.create('htp.partial', context, undefined),
            /must support commands and managed processes/u,
        );
    }
});

async function localFixture(t) {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'htp-sandbox-backend-')));
    const project = join(root, 'project');
    const temporary = join(root, 'temporary');
    await Promise.all([mkdir(project), mkdir(temporary)]);
    const marker = join(temporary, 'outer.txt');
    await writeFile(marker, 'temporary fixture');
    t.after(() => rm(root, { recursive: true, force: true }));
    let enabled = false;
    const grant = { workspacePath: project, path: temporary, access: 'write' };
    const localContext = {
        workspacePath: project,
        owner: { kind: 'workspace' },
        localEnvironment: {
            PATH: [dirname(process.execPath), process.env.PATH ?? ''].join(delimiter),
            OPENAI_API_KEY: 'fixture-secret-not-for-shell',
        },
        externalFolders: (includeHostTemporaryDirectory) => (enabled && includeHostTemporaryDirectory ? [grant] : []),
        temporaryAccessEnabled: () => enabled,
    };

    return { localContext, marker, project, enable: () => (enabled = true), disable: () => (enabled = false) };
}

test('the Local backend pairs actual command and file tools, filters environment and follows the live host grant', async (t) => {
    const { localContext, marker, project, enable, disable } = await localFixture(t);
    const registry = new SandboxBackendRegistry([localSandboxBackend]);
    const binding = registry.create('htp.local', localContext, undefined);
    const workspace = new Workspace({
        sandbox: binding.sandbox,
        filesystem: binding.filesystem,
        tools: workspaceToolsConfig(),
    });

    t.after(() => workspace.destroy());
    assert.equal(binding.sandbox.provider, 'local');
    assert.equal(binding.sandbox.status, 'pending');
    assert.deepEqual(binding.filePolicy, {
        isolation: 'host',
        temporaryAccess: 'host-grant',
        hostLsp: 'agent-filesystem',
    });

    const tools = await createWorkspaceTools(workspace);
    const toolContext = { workspace };

    await tools.write_file.execute(
        {
            path: 'fixture.cjs',
            content:
                "require('node:fs').writeFileSync('generated.json', JSON.stringify({ cwd: process.cwd(), secret: Boolean(process.env.OPENAI_API_KEY) }));",
        },
        toolContext,
    );
    await tools.execute_command.execute({ command: 'node fixture.cjs' }, toolContext);
    const generated = JSON.parse(await binding.filesystem.readFile('generated.json', { encoding: 'utf-8' }));
    assert.equal(await realpath(generated.cwd), project);
    assert.equal(generated.secret, false);
    assert.match(await tools.view.execute({ path: 'generated.json' }, toolContext), /"secret":false/u);

    await assert.rejects(binding.filesystem.readFile(marker), { name: 'PermissionError' });
    enable();
    assert.equal(await binding.filesystem.readFile(marker, { encoding: 'utf-8' }), 'temporary fixture');
    disable();
    await assert.rejects(binding.filesystem.readFile(marker), { name: 'PermissionError' });
    enable();
    binding.revoke();
    await assert.rejects(binding.filesystem.readFile(marker), { name: 'PermissionError' });
});

test('disposing a dynamic pending Local binding is coalesced and does not retire another chat', async (t) => {
    const { localContext } = await localFixture(t);
    const registry = new SandboxBackendRegistry([localSandboxBackend]);
    const first = registry.create(
        'htp.local',
        { ...localContext, owner: { kind: 'chat', threadId: 'first' } },
        undefined,
    );
    const second = registry.create(
        'htp.local',
        { ...localContext, owner: { kind: 'chat', threadId: 'second' } },
        undefined,
    );

    t.after(() => Promise.all([first.dispose(), second.dispose()]));

    assert.notEqual(first.sandbox.id, second.sandbox.id);
    assert.notEqual(first.filesystem, second.filesystem);
    assert.equal(first.sandbox.status, 'pending');
    assert.equal(second.sandbox.status, 'pending');
    const disposal = first.dispose();

    assert.equal(first.dispose(), disposal);
    await disposal;
    assert.equal(first.sandbox.status, 'destroyed');
    assert.equal(second.sandbox.status, 'pending');
});

test('both real built-in sandbox providers supply the SDK managed process methods before startup', async (t) => {
    const { localContext } = await localFixture(t);
    const registry = createBuiltinSandboxBackends();
    const local = registry.create('htp.local', localContext, undefined);
    const docker = registry.create('htp.docker', localContext, {
        id: randomUUID(),
        name: 'fixture',
        image: 'node:24-bookworm-slim',
        mounts: [],
        env: {},
    });

    t.after(() => Promise.all([local.dispose(), docker.dispose()]));

    for (const binding of [local, docker]) {
        assert.equal(binding.sandbox.status, 'pending');

        for (const method of ['spawn', 'get', 'kill']) {
            assert.equal(typeof binding.sandbox.processes[method], 'function');
        }
    }
});
