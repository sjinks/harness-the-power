import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { callLifecycle } from '@mastra/core/workspace';
import { createBuiltinSandboxBackends } from '../dist/runtime/sandbox-backends/builtins.js';
import { dockerProfileSelection } from '../dist/runtime/sandbox-backends/docker.js';
import { CHAT_SANDBOX_SETTING } from '../dist/runtime/sandbox-backends/selection.js';
import { WorkspaceSandboxBindings } from '../dist/runtime/sandbox-backends/workspace-bindings.js';

const scratch = '/htp-scratch/fixture';

function selection(threadId, value, sandboxThreadId) {
    return {
        threadId,
        sandboxThreadId,
        getThreadSetting: async (key) => {
            assert.equal(key, CHAT_SANDBOX_SETTING);

            return value;
        },
    };
}

async function fixture(t, defaultDocker = true) {
    const workspacePath = await realpath(await mkdtemp(join(tmpdir(), 'htp-bindings-')));
    let temporaryAccess = true;
    const profile = dockerProfileSelection({
        id: randomUUID(),
        name: 'fixture',
        image: 'node:22-slim',
        mounts: [],
        env: {},
    });
    const registry = createBuiltinSandboxBackends();
    const context = {
        workspacePath,
        localEnvironment: {},
        externalFolders: () => [],
        temporaryAccessEnabled: () => temporaryAccess,
    };
    const manager = new WorkspaceSandboxBindings(registry, context, defaultDocker ? profile : undefined, [profile]);

    t.after(async () => {
        await manager.disposeOverrides();
        await callLifecycle(manager.default.sandbox, 'destroy');
        await callLifecycle(manager.default.filesystem, 'destroy');
        await rm(workspacePath, { recursive: true, force: true });
    });

    return { manager, registry, profile, context, enableTemporary: (enabled) => (temporaryAccess = enabled) };
}

test('Docker commands and file tools resolve one binding per owning chat and request', async (t) => {
    const { manager, profile, enableTemporary } = await fixture(t);
    const request = {};
    const owner = selection('chat-one', profile.id);
    const [one, same] = await Promise.all([manager.resolve(owner, request), manager.resolve(owner, request)]);
    const nested = await manager.resolve(selection('child-thread', profile.id, 'chat-one'), {});
    const two = await manager.resolve(selection('chat-two', profile.id), {});
    const shared = await manager.resolve(selection('chat-three', 'workspace'), {});

    assert.equal(one, same);
    assert.equal(nested, one);
    assert.notEqual(two.sandbox.id, one.sandbox.id);
    assert.notEqual(two.filesystem, one.filesystem);
    assert.equal(shared, manager.default);
    assert.notEqual(shared.sandbox.id, one.sandbox.id);
    assert.deepEqual(one.filePolicy, { isolation: 'isolated', temporaryAccess: 'native', hostLsp: 'project-only' });
    assert.equal(one.filesystem.resolveModelPath(scratch), scratch);
    assert.equal(one.sandbox.status, 'pending');

    enableTemporary(false);
    assert.throws(() => one.filesystem.resolveModelPath(scratch), /Permission denied/u);
    enableTemporary(true);
    assert.equal(one.filesystem.resolveModelPath(scratch), scratch);

    const local = await manager.resolve(selection('chat-local', null), {});
    assert.equal(local.filePolicy.isolation, 'host');
    assert.equal(local.filePolicy.temporaryAccess, 'host-grant');
});

test('chat release destroys only its exact override and rejects stale request contexts', async (t) => {
    const { manager, profile } = await fixture(t);
    const source = selection('chat', profile.id);
    const request = {};
    const old = await manager.resolve(source, request);
    const other = await manager.resolve(selection('other', profile.id), {});

    await manager.releaseChat('chat');

    assert.equal(old.sandbox.status, 'destroyed');
    assert.throws(() => old.filesystem.resolveModelPath(scratch), /Permission denied/u);
    assert.equal(other.sandbox.status, 'pending');
    assert.equal(other.filesystem.resolveModelPath(scratch), scratch);
    await assert.rejects(manager.resolve(source, request), /retired or changed/u);

    const replacement = await manager.resolve(source, {});
    assert.notEqual(replacement.sandbox.id, old.sandbox.id);
    assert.equal(replacement.filesystem.resolveModelPath(scratch), scratch);
    assert.equal(manager.default.sandbox.status, 'pending');

    await manager.disposeOverrides();
    assert.equal(replacement.sandbox.status, 'destroyed');
    assert.equal(other.sandbox.status, 'destroyed');
    assert.equal(manager.default.sandbox.status, 'pending');
    assert.throws(() => manager.default.filesystem.resolveModelPath(scratch), /Permission denied/u);
    await assert.rejects(manager.resolve(source, {}), /retired or changed/u);
});

test('invalid saved selections and interrupted settings resolution cannot silently select host execution', async (t) => {
    const { manager, profile, registry, context } = await fixture(t, false);
    await assert.rejects(manager.resolve(selection('unknown-chat', randomUUID()), {}), /profile is unavailable/u);
    await assert.rejects(manager.resolve({ threadId: 'unknown-chat' }, {}), /selection is unavailable/u);
    assert.throws(
        () => new WorkspaceSandboxBindings(registry, context, { ...profile, backendId: 'htp.nonexistent' }),
        /backend .* is unavailable/u,
    );
    assert.throws(
        () => new WorkspaceSandboxBindings(registry, context, { ...profile, config: { ...profile.config, image: '' } }),
        /Docker image/u,
    );

    const { promise, resolve } = Promise.withResolvers();
    const source = { threadId: 'changing-chat', getThreadSetting: () => promise };
    const pending = manager.resolve(source, {});
    await manager.releaseChat('changing-chat');
    resolve(profile.id);
    await assert.rejects(pending, /retired or changed/u);
    assert.equal(await manager.resolve(selection('changing-chat', 'workspace'), {}), manager.default);

    await manager.resolve(selection('existing-chat', profile.id), {});
    await assert.rejects(manager.resolve(selection('existing-chat', null), {}), /Release the previous binding first/u);
});
