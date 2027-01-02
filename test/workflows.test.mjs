import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { WorkflowRegistry } from '../dist/runtime/workflows/registry.js';
import { softwareFactoryWorkflowPlugin } from '../dist/runtime/plugins/software-factory.js';
import { WorkflowRunStore } from '../dist/runtime/workflows/run-store.js';
import { WorkflowService } from '../dist/runtime/workflows/service.js';
import { createLogger } from '../dist/runtime/log.js';
import { startRuntime } from './helpers/runtime.mjs';

function git(root, ...args) {
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- Test fixture uses the installed Git executable.
    return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

async function fixture(t) {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'htp-workflows-')));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const root = join(directory, 'project');
    await mkdir(root);
    git(root, 'init', '-b', 'main');
    git(root, 'config', 'user.name', 'Fixture');
    git(root, 'config', 'user.email', 'fixture@example.invalid');
    await writeFile(join(root, 'tracked.txt'), 'original');
    git(root, 'add', 'tracked.txt');
    git(root, 'commit', '-m', 'initial');

    return { directory, root };
}

async function terminal(get) {
    for (let n = 0; n < 100; n++) {
        const run = await get();
        if (!['pending', 'running'].includes(run.state)) return run;
        await setTimeout(50);
    }

    assert.fail('Workflow did not reach a terminal state');
}

test('registry validates identity and exposes immutable snapshots', () => {
    const registry = new WorkflowRegistry([softwareFactoryWorkflowPlugin]);
    const [definition] = registry.list();
    definition.steps[0].name = 'changed';
    assert.notEqual(registry.list()[0].steps[0].name, 'changed');
    assert.throws(
        () => new WorkflowRegistry([softwareFactoryWorkflowPlugin, softwareFactoryWorkflowPlugin]),
        /Duplicate/,
    );
    const invalid = structuredClone(registry.list()[0]);
    assert.throws(() => new WorkflowRegistry([{ id: 'htp.invalid', workflows: [invalid] }]));
});

test('authenticated runtime runs real repository preflight, persists results, scopes and deduplicates identity', async (t) => {
    const { directory, root } = await fixture(t);
    const home = join(directory, 'home');
    const other = join(directory, 'other');
    await mkdir(home);
    await mkdir(other);
    await writeFile(join(root, 'gone.txt'), 'will be deleted');
    await writeFile(join(root, '.gitignore'), 'ignored.txt\n');
    git(root, 'add', 'gone.txt', '.gitignore');
    git(root, 'commit', '-m', 'additional files');
    await rm(join(root, 'gone.txt'));
    await writeFile(join(root, 'ignored.txt'), 'ignored');
    await writeFile(join(root, 'local-ignored.txt'), 'local ignore');
    await writeFile(join(root, '.git', 'info', 'exclude'), 'local-ignored.txt\n');
    await writeFile(join(root, 'new.txt'), 'staged');
    git(root, 'add', 'new.txt');
    await writeFile(join(root, 'tracked.txt'), 'modified longer');
    await writeFile(join(root, 'untracked.txt'), 'private');
    const index = await readFile(join(root, '.git', 'index'));
    const runtime = await startRuntime({ env: { HOME: home, COPILOT_HOME: join(home, '.copilot') } });
    t.after(() => runtime.stop());
    await runtime.call('POST', '/htp/workspaces/open', { path: root, trusted: true });
    await runtime.call('POST', '/htp/workspaces/open', { path: other, trusted: true });
    const suffix = '?workspace=' + encodeURIComponent(root);
    const unauthenticated = await fetch(runtime.baseUrl + '/htp/workflows' + suffix);
    assert.equal(unauthenticated.status, 401);
    const definitions = await runtime.call('GET', '/htp/workflows' + suffix);
    assert.equal(definitions.length, 1);
    const definition = definitions[0];
    const request = {
        requestId: randomUUID(),
        workspacePath: root,
        workflowId: definition.id,
        version: definition.version,
    };
    const responses = await Promise.all([
        runtime.call('POST', '/htp/workflow-runs', request),
        runtime.call('POST', '/htp/workflow-runs', request),
    ]);

    assert.equal(responses[0].id, responses[1].id);
    const route = '/htp/workflow-runs/' + request.requestId;
    const result = await terminal(() => runtime.call('GET', route + suffix));
    assert.equal(result.state, 'succeeded', JSON.stringify(result.events));
    assert.equal(result.steps[0].artifacts.length, 1);
    const { id: artifactId, ...artifact } = result.steps[0].artifacts[0];
    assert.match(artifactId, /^[0-9a-f-]{36}$/u);
    assert.equal(new Set(result.events.map((event) => event.id)).size, result.events.length);
    assert.deepEqual(
        [artifact],
        [
            {
                kind: 'repository-preflight',
                branch: 'main',
                commit: git(root, 'rev-parse', 'HEAD'),
                stagedPaths: 1,
                deletedPaths: 1,
                untrackedPaths: 1,
                conflictedPaths: 0,
            },
        ],
    );
    assert.deepEqual(await readFile(join(root, '.git', 'index')), index);
    const page = await runtime.call('GET', '/htp/workflow-runs' + suffix);
    assert.equal(page.runs.length, 1);
    const denied = await runtime.call('GET', route + '?workspace=' + encodeURIComponent(other), undefined, {
        raw: true,
    });

    assert.equal(denied.status, 404);
    const conflict = await runtime.call(
        'POST',
        '/htp/workflow-runs',
        { ...request, workspacePath: other },
        { raw: true },
    );

    assert.equal(conflict.status, 409);
    await runtime.call('POST', '/htp/workspaces/trust', { path: root, trusted: false });
    const untrusted = await runtime.call(
        'POST',
        '/htp/workflow-runs',
        { ...request, requestId: randomUUID() },
        { raw: true },
    );

    assert.equal(untrusted.status, 403);
    await runtime.call('POST', '/htp/workspaces/close', { path: root });
    const closed = await runtime.call('GET', route + suffix, undefined, { raw: true });
    assert.equal(closed.status, 404);
    await runtime.call('POST', '/htp/workspaces/open', { path: root, trusted: true });
    assert.equal((await runtime.call('GET', route + suffix)).state, 'succeeded');
});

test('unfinished records interrupt on restart without executing steps', async (t) => {
    const { directory, root } = await fixture(t);
    const registry = new WorkflowRegistry([softwareFactoryWorkflowPlugin]);
    const definition = registry.list()[0];
    const now = new Date().toISOString();
    const id = randomUUID();
    const store = await WorkflowRunStore.open(directory);
    await store.insert({
        id,
        workspacePath: root,
        definition,
        state: 'running',
        createdAt: now,
        updatedAt: now,
        steps: definition.steps.map((step) => ({ ...step, state: 'running', startedAt: now, artifacts: [] })),
        events: [],
    });
    store.close();
    const workspace = { path: root, trusted: true };
    const service = await WorkflowService.open(
        directory,
        registry,
        { find: (path) => (path === root ? workspace : undefined) },
        createLogger('fixture'),
    );

    t.after(() => service.close());
    const run = await service.get(root, id);
    assert.equal(run.state, 'interrupted');
    assert.equal(run.steps[0].state, 'interrupted');
});

test('explicit cancellation and revoked workspace cannot publish late artifacts', async (t) => {
    const { directory, root } = await fixture(t);
    const workspace = { path: root, trusted: true };
    let entered;
    const started = new Promise((resolve) => {
        entered = resolve;
    });
    const registry = new WorkflowRegistry([
        {
            id: 'htp.fixture',
            workflows: [
                {
                    id: 'one',
                    name: 'One',
                    version: 1,
                    description: 'Controlled fixture',
                    executionContext: 'host-readonly',
                    steps: [
                        {
                            id: 'first',
                            name: 'First',
                            execute: async ({ signal }) => {
                                await new Promise((resolve) => {
                                    signal.addEventListener('abort', resolve, { once: true });
                                    entered();
                                });

                                return [];
                            },
                        },
                    ],
                },
            ],
        },
    ]);
    const service = await WorkflowService.open(
        directory,
        registry,
        { find: (path) => (path === root ? workspace : undefined) },
        createLogger('fixture'),
    );

    t.after(() => service.close());
    const request = {
        requestId: randomUUID(),
        workspacePath: root,
        workflowId: 'htp.fixture/workflow/one',
        version: 1,
    };

    await service.start(request);
    await started;
    const result = await service.cancel(root, request.requestId);
    assert.equal(result.state, 'cancelled');
    assert.equal(result.steps[0].state, 'cancelled');
    workspace.trusted = false;
    await assert.rejects(service.start({ ...request, requestId: randomUUID() }), /Trust this workspace/);
});

test('racy tracked files never invoke repository clean filters', async (t) => {
    const { directory, root } = await fixture(t);
    const { repositoryPreflight } = await import('../dist/runtime/workflows/repository-preflight.js');
    await writeFile(join(root, '.gitattributes'), 'tracked.txt filter=fixture\n');
    const marker = join(directory, 'not-executed');
    // Git for Windows also executes this filter through its bundled shell.
    git(root, 'config', 'filter.fixture.clean', `touch "${marker.replaceAll('\\', '/')}"; cat`);
    git(root, 'add', '.gitattributes', 'tracked.txt');
    git(root, 'commit', '-m', 'enable filter');
    await rm(marker, { force: true });
    await writeFile(join(root, 'tracked.txt'), 'modified');
    git(root, 'config', 'core.trustctime', 'false');
    const indexStat = await stat(join(root, '.git', 'index'));
    await utimes(join(root, 'tracked.txt'), indexStat.atime, indexStat.mtime);
    await repositoryPreflight(root, new AbortController().signal, () => {}, directory);
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
    assert.equal((await stat(join(root, '.git', 'index'))).mtimeMs, indexStat.mtimeMs);
});

test('split index is rejected without refreshing shared-index mtime', async (t) => {
    const { directory, root } = await fixture(t);
    const { repositoryPreflight } = await import('../dist/runtime/workflows/repository-preflight.js');
    git(root, 'update-index', '--split-index');
    const gitDir = join(root, '.git');
    const shared = (await readdir(gitDir)).filter((name) => name.startsWith('sharedindex.'));
    assert.ok(shared.length > 0);
    const old = new Date('2000-01-01T00:00:00Z');
    for (const name of shared) await utimes(join(gitDir, name), old, old);
    let failure;

    try {
        await repositoryPreflight(root, new AbortController().signal, () => {}, directory);
    } catch (error) {
        failure = error;
    }

    for (const name of shared) assert.equal((await stat(join(gitDir, name))).mtimeMs, old.getTime());
    assert.match(String(failure), /split|unsupported.*index/i);
});

test('external Git includes are rejected and repository filter commands are not invoked', async (t) => {
    const { directory, root } = await fixture(t);
    const { repositoryPreflight } = await import('../dist/runtime/workflows/repository-preflight.js');
    const signal = new AbortController().signal;
    await writeFile(join(root, '.gitattributes'), 'tracked.txt filter=fixture\n');
    const marker = join(directory, 'not-executed');
    git(root, 'config', 'filter.fixture.clean', `touch "${marker}"; cat`);
    await writeFile(join(root, 'tracked.txt'), 'new content');
    await repositoryPreflight(root, signal, () => {}, directory);
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
    await writeFile(join(directory, 'outside-config'), '[core]\n\tbare = true\n');
    git(root, 'config', 'include.path', join(directory, 'outside-config'));
    await assert.rejects(
        repositoryPreflight(root, signal, () => {}, directory),
        /external Git configuration includes/,
    );
});

test('private index snapshot preserves conflict and unborn repository counts', async (t) => {
    const { directory, root } = await fixture(t);
    const { repositoryPreflight } = await import('../dist/runtime/workflows/repository-preflight.js');
    git(root, 'checkout', '-b', 'side');
    await writeFile(join(root, 'tracked.txt'), 'side');
    git(root, 'add', 'tracked.txt');
    git(root, 'commit', '-m', 'side');
    git(root, 'checkout', 'main');
    await writeFile(join(root, 'tracked.txt'), 'main');
    git(root, 'add', 'tracked.txt');
    git(root, 'commit', '-m', 'main');
    assert.throws(() => git(root, 'merge', '--no-edit', 'side'));
    const preflight = (path) => repositoryPreflight(path, new AbortController().signal, () => {}, directory);
    const result = await preflight(root);
    assert.equal(result.conflictedPaths, 1);
    assert.equal(result.stagedPaths, 1);
    const unborn = join(directory, 'unborn');
    await mkdir(unborn);
    git(unborn, 'init', '-b', 'main');
    const empty = await preflight(unborn);
    assert.equal(empty.branch, 'main');
    assert.equal(empty.commit, null);
    assert.equal(empty.stagedPaths, 0);
    await writeFile(join(unborn, 'new.txt'), 'first staged file');
    git(unborn, 'add', 'new.txt');
    const staged = await preflight(unborn);
    assert.equal(staged.commit, null);
    assert.equal(staged.stagedPaths, 1);
    assert.equal(staged.untrackedPaths, 0);
    assert.equal(
        (await readdir(directory)).some((name) => name.startsWith('workflow-preflight-')),
        false,
    );
});

test('redirected nested objects and refs are refused before Git can read them', async (t) => {
    const { directory, root } = await fixture(t);
    const { repositoryPreflight } = await import('../dist/runtime/workflows/repository-preflight.js');
    const outside = join(directory, 'external');
    await mkdir(outside);
    const preflight = () => repositoryPreflight(root, new AbortController().signal, () => {}, directory);
    const objectAlias = join(root, '.git', 'objects', 'zz');
    await symlink(outside, objectAlias, 'dir');
    await assert.rejects(preflight(), /redirected or special Git metadata/);
    await rm(objectAlias);
    const refAlias = join(root, '.git', 'refs', 'heads', 'alias');
    await symlink(outside, refAlias, 'dir');
    await assert.rejects(preflight(), /redirected or special Git metadata/);
    assert.equal(
        (await readdir(directory)).some((name) => name.startsWith('workflow-preflight-')),
        false,
    );
});
