import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createServer } from 'vite';
import { collectFileContext } from '../dist/runtime/file-context.js';
import { withFileContext } from '../dist/shared/file-context.js';
import { observe, startRuntime } from './helpers/runtime.mjs';

const server = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
});

after(() => server.close());
const { AppController } = await server.ssrLoadModule('/src/renderer/state/controller.ts');
const { contextScope, setContextDraft, removeContextSelection } = await server.ssrLoadModule(
    '/src/renderer/lib/file-context.ts',
);

async function fixture(t) {
    const home = await mkdtemp(join(tmpdir(), 'htp-file-context-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const root = join(home, 'workspace with spaces');
    await mkdir(join(root, 'nested'), { recursive: true });
    await writeFile(join(root, 'α.txt'), 'original α\n');
    await writeFile(join(root, 'nested/b.txt'), 'nested content\n');

    return { home, root, file: join(root, 'α.txt') };
}

test('single/multiple files and overlapping folders preserve sources and complete text exactly once', async (t) => {
    const { root, file } = await fixture(t);
    const single = await collectFileContext(root, [file]);
    assert.deepEqual(single.files, [{ path: 'α.txt', content: 'original α\n', bytes: 12 }]);
    const multiple = await collectFileContext(root, [file, join(root, 'nested/b.txt')]);
    assert.equal(multiple.files.length, 2);
    const folder = await collectFileContext(root, [file, root, root, join(root, 'nested')]);
    assert.deepEqual(folder.selections, ['.']);
    assert.deepEqual(folder.files.map((entry) => [entry.path, entry.content]).sort(), [
        ['nested/b.txt', 'nested content\n'],
        ['α.txt', 'original α\n'],
    ]);
    assert.equal(folder.bytes, 27);
    assert.equal(folder.excluded.length, 0);
    assert.ok(Number.isFinite(Date.parse(folder.capturedAt)));
});

test('folder policy reports Git ignores, generated folders, binary content, encodings and symlinks', async (t) => {
    const { home, root } = await fixture(t);
    // The integration fixture deliberately uses the same PATH-resolved Git executable as the application.
    // eslint-disable-next-line sonarjs/no-os-command-from-path
    execFileSync('git', ['init', '-q', root]);
    await writeFile(join(root, '.gitignore'), 'secret.txt\n');
    await writeFile(join(root, 'secret.txt'), 'must not be attached');
    await mkdir(join(root, 'node_modules'));
    await writeFile(join(root, 'node_modules/huge.js'), Buffer.alloc(300000));
    await writeFile(join(root, 'binary.bin'), Buffer.from([0, 1, 2]));
    await writeFile(join(root, 'invalid.txt'), Buffer.from([0xff]));
    await symlink(home, join(root, 'outside-link'));
    const snapshot = await collectFileContext(root, [root]);
    assert.deepEqual(snapshot.files.map((file) => file.path).sort(), ['.gitignore', 'nested/b.txt', 'α.txt']);
    assert.deepEqual(snapshot.excluded.map((entry) => entry.path).sort(), [
        '.git',
        'binary.bin',
        'invalid.txt',
        'node_modules',
        'outside-link',
        'secret.txt',
    ]);
    assert.match(snapshot.excluded.find((entry) => entry.path === 'binary.bin').reason, /Binary/);
    assert.match(snapshot.excluded.find((entry) => entry.path === 'outside-link').reason, /Symlink/);
    await assert.rejects(collectFileContext(root, [join(root, 'secret.txt')]), /No supported text/);
});

test('outside, missing, symlink and symlink-ancestor selections reject instead of reading unintended paths', async (t) => {
    const { home, root } = await fixture(t);
    await writeFile(join(home, 'outside.txt'), 'private');
    await symlink(home, join(root, 'link'));
    await assert.rejects(collectFileContext(root, [join(home, 'outside.txt')]), /inside the current workspace/);
    await assert.rejects(collectFileContext(root, [join(root, 'missing.txt')]), { code: 'ENOENT' });
    await assert.rejects(collectFileContext(root, [join(root, 'link')]), /Symlink selections/);
    await assert.rejects(collectFileContext(root, [join(root, 'link/outside.txt')]), /Symlink selections/);
    await assert.rejects(collectFileContext(root, []), /between 1 and 100/);
});

test('per-file and total byte boundaries reject whole collections without truncation', async (t) => {
    const { root } = await fixture(t);
    const paths = [];

    for (let index = 0; index < 5; index++) {
        const path = join(root, `limit-${index}.txt`);
        await writeFile(path, 'x'.repeat(256 * 1024));
        paths.push(path);
    }

    const accepted = await collectFileContext(root, paths.slice(0, 4));
    assert.equal(accepted.bytes, 1024 * 1024);
    assert.equal(accepted.files[0].content.length, 256 * 1024);
    await assert.rejects(collectFileContext(root, paths), /Context exceeds/);
    await writeFile(paths[0], 'x'.repeat(256 * 1024 + 1));
    await assert.rejects(collectFileContext(root, [paths[0]]), /Context exceeds/);
});

test('file-count and directory-scan limits refuse oversize folders', async (t) => {
    const { root } = await fixture(t);
    const many = join(root, 'many');
    await mkdir(many);
    await Promise.all(Array.from({ length: 100 }, (_, index) => writeFile(join(many, `${index}.txt`), 'x')));
    assert.equal((await collectFileContext(root, [many])).files.length, 100);
    await writeFile(join(many, 'extra.txt'), 'x');
    await assert.rejects(collectFileContext(root, [many]), /Context exceeds/);
    const huge = join(root, 'huge');
    await mkdir(huge);

    for (let start = 0; start < 5000; start += 100) {
        await Promise.all(Array.from({ length: 100 }, (_, index) => writeFile(join(huge, `${start + index}.txt`), '')));
    }

    await assert.rejects(collectFileContext(root, [huge]), /5,000 entries/);
});

test('removal and draft scopes isolate workspace/session selections while preserving other context', async (t) => {
    const { root, file } = await fixture(t);
    const snapshot = await collectFileContext(root, [file, join(root, 'nested')]);
    const app = new AppController();
    const a = contextScope(root, 'session-a');
    const b = contextScope(root, 'session-b');
    const other = contextScope('/different workspace', 'session-a');
    setContextDraft(app, a, snapshot);
    assert.equal(app.state.contextDrafts.get(b), undefined);
    assert.equal(app.state.contextDrafts.get(other), undefined);
    const removed = removeContextSelection(snapshot, 'nested');
    setContextDraft(app, a, removed);
    assert.deepEqual(
        app.state.contextDrafts.get(a).files.map((entry) => entry.path),
        ['α.txt'],
    );
    assert.equal(app.state.contextDrafts.get(a).bytes, 12);
    assert.equal(removeContextSelection(removed, 'α.txt'), undefined);
    setContextDraft(app, a);
    assert.equal(app.state.contextDrafts.size, 0);
});

test(
    'submitted snapshot survives runtime restart and later disk changes through native message persistence',
    { timeout: 90000 },
    async (t) => {
        let runtime;
        t.after(async () => runtime?.stop());
        const { home, root, file } = await fixture(t);
        const data = join(home, 'data');
        const env = { HOME: home, COPILOT_HOME: join(home, '.copilot'), HTP_DATA_DIR: data };
        runtime = await startRuntime({ env });
        await runtime.call('POST', '/htp/workspaces/open', { path: root, trusted: true });
        const bootstrap = await runtime.call('GET', '/htp/bootstrap');
        const controller = bootstrap.workspaces.find((entry) => entry.path === root).controllerId;
        const query = `?workspace=${encodeURIComponent(root)}`;
        const collected = await runtime.call('POST', `/htp/fs/context${query}`, { paths: [file] }, { raw: true });
        assert.equal(collected.status, 200);
        const snapshot = collected.body;
        const rejected = await runtime.call('POST', `/htp/fs/context${query}`, { paths: [home] }, { raw: true });
        assert.equal(rejected.status, 403);
        await symlink(join(home, 'missing-target'), join(root, 'dangling'));
        const listing = await runtime.call('GET', `/htp/fs/tree?path=${encodeURIComponent(root)}&followSymlinks=false`);
        assert.equal(listing.find((entry) => entry.name === 'dangling').symlink, true);
        assert.equal(listing.find((entry) => entry.name === 'α.txt').type, 'file');
        const session = await runtime.call('POST', '/htp/sessions', { workspacePath: root, modelId: 'mock/scripted' });
        const content = withFileContext('Describe this file.', snapshot);
        const observer = observe(runtime.client, controller, session.id);

        try {
            await runtime.call('POST', `/htp/sessions/${session.id}/messages`, { workspacePath: root, content });
            const ended = await observer.waitFor((event) => event.type === 'agent_end' || event.type === 'error', {
                label: 'context turn end',
            });

            assert.equal(ended.type, 'agent_end');
        } finally {
            observer.close();
        }

        await runtime.stop();
        runtime = undefined;
        await writeFile(file, 'changed after sending');
        runtime = await startRuntime({ env });
        await runtime.call('POST', '/htp/workspaces/open', { path: root, trusted: true });
        await runtime.call('POST', `/htp/sessions/${session.id}/resume${query}`, {});
        const page = await runtime.client.getAgentController(controller).session(session.id).listMessages(session.id);
        const messages = Array.isArray(page) ? page : page.messages;
        const texts = messages
            .filter((message) => message.role === 'user' || (message.role === 'signal' && message.type === 'user'))
            .flatMap((message) => message.content.parts ?? [])
            .map((part) => part.text ?? '');

        assert.ok(texts.includes(content));
        const persisted = JSON.parse(
            texts
                .find((text) => text.includes('## Selected file context'))
                .split('\n\n')
                .at(-1)
                .replace(/^```json\n|\n```$/g, ''),
        );

        assert.equal(persisted.files[0].content, 'original α\n');
        assert.equal(persisted.workspacePath, root);
        assert.equal(persisted.capturedAt, snapshot.capturedAt);
        assert.equal(withFileContext('plain prompt'), 'plain prompt');
    },
);
