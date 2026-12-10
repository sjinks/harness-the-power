import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// Minimal locked-layout bytes test the installer boundary; actual native
// observation tests independently verify the resulting persistence behavior.
const source = `var SyncObservationStrategy = class {};
const metadata = {
    suggestedResponse: metadataUpdate.suggestedResponse ?? processed.suggestedContinuation,
    currentTask: metadataUpdate.currentTask ?? processed.currentTask,
    threadTitle: metadataUpdate.threadTitle ?? processed.threadTitle,
};
`;
async function fixture(t, version = '1.44.0') {
    const root = await mkdtemp(join(tmpdir(), 'htp-observer-compat-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const sdk = join(root, 'node_modules/@mastra/memory');
    await mkdir(join(sdk, 'dist'), { recursive: true });
    await writeFile(join(sdk, 'package.json'), JSON.stringify({ version, exports: './dist/index.js' }));
    await writeFile(join(sdk, 'dist/index.js'), '');
    const files = ['src-a.js', 'src-b.cjs'].map((name) => join(sdk, 'dist', name));
    for (const file of files) await writeFile(file, source);
    const script = join(root, 'patch.mjs');
    await writeFile(script, await readFile(new URL('../scripts/patch-observer-continuation.mjs', import.meta.url)));
    return { files, run: () => spawnSync(process.execPath, [script], { encoding: 'utf8' }) };
}

test('the compatibility patch updates both module formats and is idempotent', async (t) => {
    const { files, run } = await fixture(t);
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    const patched = await Promise.all(files.map((file) => readFile(file, 'utf8')));
    assert.ok(
        patched.every((text) => text !== source),
        'both shipped formats need the fix',
    );
    const again = run();
    assert.equal(again.status, 0, again.stderr);
    assert.deepEqual(await Promise.all(files.map((file) => readFile(file, 'utf8'))), patched);
});

test('an unknown SDK version fails without changing either module', async (t) => {
    const { files, run } = await fixture(t, '1.45.0');
    const result = run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Revalidate the Observer continuation compatibility patch/);
    assert.deepEqual(await Promise.all(files.map((file) => readFile(file, 'utf8'))), [source, source]);
});

test('an unexpected second module layout fails before modifying the valid first module', async (t) => {
    const { files, run } = await fixture(t);
    const invalid = source.replace('processed.currentTask', 'processed.unknownTask');
    await writeFile(files[1], invalid);
    const result = run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Unexpected Observer continuation layout/);
    assert.deepEqual(await Promise.all(files.map((file) => readFile(file, 'utf8'))), [source, invalid]);
});
