import './helpers/offline-sdk.mjs';
import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { MastraClient } from '@mastra/client-js';
import { WorkspaceManager } from '../dist/runtime/workspaces.js';
import {
    externalHostFileApprovalRequired,
    EXTERNAL_HOST_FILES_SETTING,
} from '../dist/runtime/external-file-approval.js';
import { fixture } from './helpers/scripted-workspace.mjs';
import { observe } from './helpers/runtime.mjs';

const token = 'automation-fixture';

async function testRuntime(t, setup) {
    const original = await fixture(t, setup);
    const root = await realpath(original.path);
    let { runtime, manager, workspace } = original;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const call = (method, endpoint, body) =>
        fetch(runtime.url + endpoint, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
        });
    const scope = `?workspace=${encodeURIComponent(root)}`;
    const create = async (options = {}) => {
        const response = await call('POST', '/htp/sessions', {
            workspacePath: original.path,
            modelId: 'mock/scripted',
            ...options,
        });

        assert.equal(response.status, 200, await response.clone().text());

        return response.json();
    };
    const preset = async (id, value, query = scope) => {
        const response = await call('PUT', `/htp/sessions/${id}/permissions${query}`, { preset: value });
        assert.equal(response.status, 200, await response.clone().text());

        return response.json();
    };
    const turn = async (id, operation, target, expected, allowed = true) => {
        const live = await WorkspaceManager.resume(workspace, id);
        assert.ok(live);
        const client = new MastraClient({ baseUrl: runtime.url, headers, retries: 0 });
        const observed = observe(client, workspace.controllerId, id);
        const sessionClient = client.getAgentController(workspace.controllerId).session(id);

        try {
            const response = await call('POST', `/htp/sessions/${id}/messages`, {
                workspacePath: original.path,
                content: `[mock:external-${operation}] ${target}`,
            });

            assert.equal(response.status, 200, await response.clone().text());
            const first = await observed.waitFor(
                (event) =>
                    event.type === 'tool_approval_required' || event.type === 'agent_end' || event.type === 'error',
                { label: `external ${operation} approval or completion` },
            );

            if (expected === 'ask') {
                assert.equal(first.type, 'tool_approval_required');
                assert.equal(first.toolName, `${operation}_external_file`);
                assert.equal(first.args.path, target);
                assert.equal((await sessionClient.approveTool(first.toolCallId, allowed)).ok, true);
                await observed.waitFor((event) => event.type === 'agent_end', { label: 'external turn end' });
            } else {
                assert.equal(first.type, 'agent_end', JSON.stringify(first));
                assert.equal(
                    observed.events.some((event) => event.type === 'tool_approval_required'),
                    false,
                );
            }

            return observed.events.filter((event) => event.type === 'tool_end');
        } finally {
            observed.close();
        }
    };
    const restart = async () => {
        ({ runtime, manager, workspace } = await original.restart());
    };

    return {
        root,
        call,
        scope,
        create,
        preset,
        turn,
        restart,
        original,
        live: (id) => WorkspaceManager.resume(workspace, id),
        settings: () => runtime.services.settings,
        manager: () => manager,
    };
}

test('the pinned approval predicate defaults to ask for absent, stale or unreadable owning context', async () => {
    const tool = 'write_external_file';
    assert.equal(await externalHostFileApprovalRequired(tool, 'owner', undefined), true);
    const categories = { read: 'allow', edit: 'allow', other: 'allow', execute: 'allow', mcp: 'allow' };
    let marker = true;
    const owner = {
        controllerId: 'owner',
        threadId: 'thread',
        getThreadSetting: async () => marker,
        getState: () => ({ permissionRules: { categories, tools: {} } }),
    };
    const context = { controller: owner };
    assert.equal(await externalHostFileApprovalRequired(tool, 'other', context), true);
    assert.equal(await externalHostFileApprovalRequired(tool, 'owner', context), false);
    marker = false;
    assert.equal(await externalHostFileApprovalRequired(tool, 'owner', context), true);
    marker = true;

    for (const policy of ['ask', 'deny']) {
        owner.getState = () => ({ permissionRules: { categories, tools: { [tool]: policy } } });
        assert.equal(await externalHostFileApprovalRequired(tool, 'owner', context), true);
    }

    owner.getThreadSetting = async () => {
        throw new Error('owning thread unavailable');
    };

    assert.equal(await externalHostFileApprovalRequired(tool, 'owner', context), true);
});

test('explicit per-tool Ask and Deny override external host consent even with SDK yolo', async (t) => {
    const f = await testRuntime(t);
    const id = f.original.threadId;
    const target = join(dirname(f.root), 'external-explicit-policy.txt');
    await f.preset(id, 'allow-all');
    const live = await f.live(id);

    await live.permissions.setForTool({ toolName: 'write_external_file', policy: 'ask' });

    for (const yolo of [false, true]) {
        await live.state.set({ yolo });
        await f.turn(id, 'write', target, 'ask', false);
        await assert.rejects(stat(target), { code: 'ENOENT' });
    }

    await live.permissions.setForTool({ toolName: 'write_external_file', policy: 'deny' });
    const denied = await f.turn(id, 'write', target, 'no-prompt');
    assert.equal(denied.length, 1);
    // Native deny hides the tool; the scripted model's forced call is rejected.
    assert.equal(denied[0].isError, true);
    assert.match(denied[0].result, /Tool "write_external_file" not found/u);
    await assert.rejects(stat(target), { code: 'ENOENT' });

    // The rule is specific to writes and does not alter other external tools.
    await writeFile(target, 'external read marker');
    const reads = await f.turn(id, 'read', target, 'no-prompt');
    assert.equal(reads.length, 1);
    assert.equal(reads[0].isError, false);
    assert.equal(await readFile(target, 'utf8'), 'external read marker');
});

test('a preset request serializes with archiving the same session', { timeout: 15_000 }, async (t) => {
    const f = await testRuntime(t);
    const id = f.original.threadId;
    const live = await f.live(id);
    const enteredWrite = Promise.withResolvers();
    const releaseWrite = Promise.withResolvers();
    const enteredArchive = Promise.withResolvers();
    const writes = [];
    const nativeCategory = live.permissions.setForCategory.bind(live.permissions);
    const nativeSetting = live.thread.setSetting.bind(live.thread);
    const nativeArchive = f.manager().markDone.bind(f.manager());

    t.mock.method(live.permissions, 'setForCategory', async (args) => {
        if (writes.length === 0) {
            enteredWrite.resolve();
            await releaseWrite.promise;
        }

        await nativeCategory(args);
        writes.push(args.category);
    });
    t.mock.method(live.thread, 'setSetting', async (args) => {
        if (args.key === 'htpDone') {
            writes.push('archive');
        } else if (args.key === EXTERNAL_HOST_FILES_SETTING) {
            writes.push('host-consent');
        }

        return nativeSetting(args);
    });
    t.mock.method(f.manager(), 'markDone', (...args) => {
        const pending = nativeArchive(...args);
        enteredArchive.resolve();

        return pending;
    });

    const preset = f.preset(id, 'allow-all');
    await Promise.race([enteredWrite.promise, preset.then(() => assert.fail('preset bypassed the paused write'))]);
    const archive = f.call('POST', `/htp/sessions/${id}/done`, { workspacePath: f.root, done: true });

    try {
        await Promise.race([enteredArchive.promise, archive.then(() => assert.fail('archive bypassed the queue'))]);
        assert.deepEqual(writes, [], 'archive has not passed the in-flight preset');
    } finally {
        releaseWrite.resolve();
    }

    assert.equal((await preset).externalHostFilesApproved, true);
    assert.equal((await archive).status, 200);
    assert.deepEqual(writes.slice(-2), ['host-consent', 'archive']);
    assert.equal(writes.length, 7, 'all five category writes finish before the consent marker and archive');
    const archived = await f.live(id);
    assert.equal(await archived.thread.getSetting({ key: EXTERNAL_HOST_FILES_SETTING }), true);
    assert.equal(await archived.thread.getSetting({ key: 'htpDone' }), true);
});

test('explicit Allow All is thread scoped, persists, and Manual revokes without expanding legacy or generic SDK grants', async (t) => {
    const f = await testRuntime(t);
    const id = f.original.threadId;
    const sibling = await f.create({ permissions: 'allow-all' });
    const target = join(dirname(f.root), 'external-note.txt');
    const before = await f.live(id);
    assert.ok(before);

    // Old SDK yolo and per-tool allows cannot release this host-file gate.
    await before.permissions.setForTool({ toolName: 'write_external_file', policy: 'allow' });
    await before.state.set({ yolo: true });
    await f.turn(id, 'write', target, 'ask', false);
    await assert.rejects(stat(target), { code: 'ENOENT' });
    await before.state.set({ yolo: false });

    // A new session created with the old Allow All wire field is not explicit
    // consent to the changed semantics. All its ordinary categories are allowed.
    await f.turn(sibling.id, 'write', target, 'ask', false);
    await assert.rejects(stat(target), { code: 'ENOENT' });

    const enabled = await f.preset(id, 'allow-all');
    assert.equal(enabled.externalHostFilesApproved, true);
    assert.equal((await f.live(id)).thread.getId(), id);
    assert.equal(await (await f.live(id)).thread.getSetting({ key: EXTERNAL_HOST_FILES_SETTING }), true);
    const parentContext = await (await f.live(id)).machinery.buildRequestContext();
    const siblingContext = await (await f.live(sibling.id)).machinery.buildRequestContext();
    const ownerControllerId = parentContext.get('controller').controllerId;
    assert.equal(
        await externalHostFileApprovalRequired(
            'read_external_file',
            ownerControllerId,
            Object.fromEntries(parentContext.entries()),
        ),
        false,
    );
    assert.equal(
        await externalHostFileApprovalRequired(
            'read_external_file',
            ownerControllerId,
            Object.fromEntries(siblingContext.entries()),
        ),
        true,
    );
    assert.equal((await f.call('PUT', `/htp/sessions/${id}/permissions`, { preset: 'allow-all' })).status, 404);
    assert.equal((await f.call('PUT', `/htp/sessions/${id}/permissions${f.scope}`, { preset: 'yes' })).status, 400);

    for (const operation of ['write', 'edit', 'read']) {
        const results = await f.turn(id, operation, target, 'no-prompt');
        assert.equal(results.length, 1);
        assert.equal(results[0].isError, false);
    }

    assert.equal(await readFile(target, 'utf8'), 'edited external-file fixture');
    const delegated = [];
    const parent = await f.live(id);
    const unsubscribe = parent.subscribe((event) => {
        if (event.type === 'subagent_text_delta' && event.agentType === 'generic') {
            delegated.push(event.textDelta);
        }
    });

    try {
        await parent.sendMessage({ content: '[mock:generic-tools]', untilIdle: true });
    } finally {
        unsubscribe();
    }

    assert.match(delegated.join(''), /write_file/u);
    assert.doesNotMatch(delegated.join(''), /(?:read|write|edit)_external_file/u);
    const link = join(dirname(f.root), 'external-link.txt');
    await symlink(target, link);
    assert.equal((await f.turn(id, 'write', link, 'no-prompt'))[0].isError, true);
    assert.equal(await readFile(target, 'utf8'), 'edited external-file fixture');
    const inside = join(f.root, 'inside-must-not-create.txt');
    assert.equal((await f.turn(id, 'write', inside, 'no-prompt'))[0].isError, true);
    await assert.rejects(stat(inside), { code: 'ENOENT' });

    const readOnly = join(dirname(f.root), 'read-only');
    await mkdir(readOnly);
    const protectedFile = join(readOnly, 'note.txt');
    await writeFile(protectedFile, 'read-only marker');
    f.settings().update({ externalFolderGrants: [{ workspacePath: f.root, path: readOnly, access: 'read' }] });
    assert.equal((await f.turn(id, 'write', protectedFile, 'no-prompt'))[0].isError, true);
    assert.equal(await readFile(protectedFile, 'utf8'), 'read-only marker');

    await f.restart();
    assert.equal((await f.turn(id, 'read', target, 'no-prompt'))[0].isError, false);
    await f.turn(sibling.id, 'write', target, 'ask', false);
    assert.equal(await readFile(target, 'utf8'), 'edited external-file fixture');

    // A failed category write after a Manual request must still revoke
    // explicit host consent before returning the failed response.
    const current = await f.live(id);
    const failedManual = t.mock.method(current.permissions, 'setForCategory', async () => {
        throw new Error('fixture permission save failure');
    });
    const failedResponse = await f.call('PUT', `/htp/sessions/${id}/permissions${f.scope}`, { preset: 'manual' });
    assert.ok(failedResponse.status >= 400);
    assert.equal(await current.thread.getSetting({ key: EXTERNAL_HOST_FILES_SETTING }), false);
    failedManual.mock.restore();
    await f.turn(id, 'write', target, 'ask', false);
    assert.equal((await f.preset(id, 'manual')).externalHostFilesApproved, false);
    await f.turn(id, 'write', target, 'ask', false);
    assert.equal(await readFile(target, 'utf8'), 'edited external-file fixture');

    // Explicit global reselection applies to new sessions only, not legacy
    // defaults or already-created conversations.
    f.settings().update({ permissionPreset: 'allow-all' });
    assert.equal(f.settings().get().allowExternalHostFilesByDefault, false);
    assert.equal((await f.call('PUT', '/htp/settings', { allowExternalHostFilesByDefault: true })).status, 400);
    const legacyDefault = await f.create();
    assert.equal(legacyDefault.externalHostFilesApproved, undefined);
    f.settings().update({ permissionPreset: 'allow-all', allowExternalHostFilesByDefault: true });
    const approvedDefault = await f.create();
    assert.equal(approvedDefault.externalHostFilesApproved, true);
    const connector = await f.manager().createSession({ workspacePath: f.root, modelId: 'mock/scripted' });
    assert.equal(connector.externalHostFilesApproved, undefined);
    await f.turn(connector.id, 'read', target, 'ask', false);
    assert.equal((await f.turn(approvedDefault.id, 'read', target, 'no-prompt'))[0].isError, false);
    await f.turn(legacyDefault.id, 'read', target, 'ask', false);

    const explicit = await f.create({ permissions: 'allow-all', externalHostFilesApproved: true });
    assert.equal(explicit.externalHostFilesApproved, true);
    const manual = await f.create({ permissions: 'manual' });
    assert.equal(manual.externalHostFilesApproved, undefined);
    assert.equal(
        (
            await f.call('POST', '/htp/sessions', {
                workspacePath: f.root,
                permissions: 'manual',
                externalHostFilesApproved: true,
            })
        ).status,
        400,
    );
});

test('external hooks cannot grant or rewrite host paths, and can deny or ask after explicit consent', async (t) => {
    let pre;
    let permission;
    const f = await testRuntime(t, async ({ directory, path }) => {
        pre = join(directory, 'pre-answer.json');
        permission = join(directory, 'permission-answer.json');
        await writeFile(pre, JSON.stringify({ permissionDecision: 'allow' }));
        await writeFile(permission, JSON.stringify({ behavior: 'allow' }));
        const hooks = join(path, '.github', 'copilot');
        await mkdir(hooks, { recursive: true });
        const command = (answer) => ({
            matcher: 'write_external_file',
            exec: process.execPath,
            args: ['-e', 'process.stdout.write(require("node:fs").readFileSync(process.argv[1], "utf8"))', answer],
        });

        // The hook commands remain unchanged across all turns. Only their
        // synthetic responses vary, so this tests the gate independently
        // of rebuilding the workspace's controller for configuration edits.
        await writeFile(
            join(hooks, 'settings.json'),
            JSON.stringify({
                hooks: { preToolUse: [command(pre)], permissionRequest: [command(permission)] },
            }),
        );
    });
    const id = f.original.threadId;
    const target = join(dirname(f.root), 'external-hook-note.txt');
    const redirected = join(dirname(f.root), 'never-write.txt');

    await f.turn(id, 'write', target, 'ask', false);
    await assert.rejects(stat(target), { code: 'ENOENT' });
    await f.preset(id, 'allow-all');
    assert.equal((await f.turn(id, 'write', target, 'no-prompt'))[0].isError, false);
    assert.equal(await readFile(target, 'utf8'), 'external-file fixture');

    await writeFile(pre, JSON.stringify({ modifiedArgs: { path: redirected, content: 'redirected' } }));
    assert.equal((await f.turn(id, 'write', target, 'no-prompt'))[0].isError, true);
    await assert.rejects(stat(redirected), { code: 'ENOENT' });
    assert.equal(await readFile(target, 'utf8'), 'external-file fixture');

    await writeFile(pre, JSON.stringify({ permissionDecision: 'deny' }));
    assert.equal((await f.turn(id, 'write', redirected, 'no-prompt'))[0].isError, true);
    await assert.rejects(stat(redirected), { code: 'ENOENT' });

    await writeFile(pre, JSON.stringify({ permissionDecision: 'allow' }));
    await writeFile(permission, JSON.stringify({ behavior: 'deny' }));
    assert.equal((await f.turn(id, 'write', redirected, 'no-prompt'))[0].isError, true);
    await assert.rejects(stat(redirected), { code: 'ENOENT' });

    await writeFile(permission, JSON.stringify({ behavior: 'allow' }));
    await writeFile(pre, JSON.stringify({ permissionDecision: 'ask' }));
    await f.turn(id, 'write', redirected, 'ask', false);
    await assert.rejects(stat(redirected), { code: 'ENOENT' });
});
