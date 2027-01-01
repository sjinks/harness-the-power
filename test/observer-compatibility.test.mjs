import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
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

async function fixture(t, version = '1.45.0') {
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

    return { root, files, run: () => spawnSync(process.execPath, [script], { encoding: 'utf8' }) };
}

// Independent locked-layout fixture for the workspace write receipt patch.
// The native Docker write/view test exercises behavior against the real SDK.
const workspaceLayouts = [
    {
        name: 'workspace-a.js',
        pathModule: 'path',
        writeArgument: 'path$1',
        declaration: 'const writeFileTool = createTool({',
        original: 'const resolvedPath = path.isAbsolute(path$1) ? filesystem.resolveAbsolutePath?.(path$1) : void 0;',
        expected:
            'const resolvedPath = path.isAbsolute(path$1) ? (typeof filesystem.resolveModelPath === "function" ? filesystem.resolveModelPath(path$1) : filesystem.resolveAbsolutePath?.(path$1)) : void 0;',
    },
    {
        name: 'workspace-b.cjs',
        pathModule: 'path.default',
        writeArgument: 'path$5',
        declaration: 'const writeFileTool = require_tool.createTool({',
        original:
            'const resolvedPath = path.default.isAbsolute(path$5) ? filesystem.resolveAbsolutePath?.(path$5) : void 0;',
        expected:
            'const resolvedPath = path.default.isAbsolute(path$5) ? (typeof filesystem.resolveModelPath === "function" ? filesystem.resolveModelPath(path$5) : filesystem.resolveAbsolutePath?.(path$5)) : void 0;',
    },
];

// Include the native inspection and all automatic diagnostics call sites in
// the same pristine workspace modules as the write receipt. These are locked
// layout bytes, not copies of the patch implementation.
function hostLspLayout({ pathModule, writeArgument }) {
    return [
        'async function getEditDiagnosticsText(workspace, filePath, content) {',
        `const absolutePath = workspace.filesystem?.resolveAbsolutePath?.(filePath) ?? (isWindowsRoot ? ${pathModule}.win32.resolve(lspManager.root, filePath.replace(/^\\/+/, "")) : ${pathModule}.posix.resolve(lspManager.root, filePath.replace(/^\\/+/, "")));`,
        'output += await getEditDiagnosticsText(workspace, path, modifiedContent);',
        'output += await getEditDiagnosticsText(workspace, path, result.content);',
        `output += await getEditDiagnosticsText(workspace, ${writeArgument}, content);`,
        'const absolutePath = getAbsolutePath(filePath, lspManager.root, workspace.filesystem?.resolveAbsolutePath?.bind(workspace.filesystem));',
    ].join('\n');
}

async function workspaceFixture(root, version = '1.91.0') {
    const sdk = join(root, 'node_modules/@mastra/core');
    await mkdir(join(sdk, 'dist'), { recursive: true });
    await writeFile(join(sdk, 'package.json'), JSON.stringify({ version, exports: './dist/index.js' }));
    await writeFile(join(sdk, 'dist/index.js'), '');
    const files = workspaceLayouts.map(({ name }) => join(sdk, 'dist', name));
    const sources = workspaceLayouts.map(
        (layout) => `${layout.declaration}\n${layout.original}\n${hostLspLayout(layout)}\n`,
    );
    const expected = sources.map((source, index) =>
        source.replace(workspaceLayouts[index].original, workspaceLayouts[index].expected),
    );

    for (const [index, file] of files.entries()) await writeFile(file, sources[index]);
    const script = join(root, 'workspace-patch.mjs');
    await copyFile(new URL('../scripts/patch-workspace-model-path.mjs', import.meta.url), script);

    return { files, sources, expected, run: () => spawnSync(process.execPath, [script], { encoding: 'utf8' }) };
}

for (const mode of ['dev', 'dev-shell', 'dev:node', 'build:node']) {
    test(`${mode} patches fresh SDK modules before startup and rejects an unsupported SDK`, async (t) => {
        const versions = [
            { observer: '1.45.0', workspace: '1.91.0' },
            {
                observer: '1.46.0',
                workspace: '1.91.0',
                error: /Revalidate the Observer continuation compatibility patch/,
            },
            {
                observer: '1.45.0',
                workspace: '1.92.0',
                error: /Revalidate the workspace model path compatibility patch/,
            },
            {
                observer: '1.45.0',
                workspace: '1.91.0',
                invalidLayout: true,
                error: /Unexpected workspace host LSP layout/,
            },
        ];

        for (const { observer, workspace, error, invalidLayout } of versions) {
            const { root } = await fixture(t, observer);
            const { files, sources } = await workspaceFixture(root, workspace);

            if (invalidLayout) {
                await writeFile(files[1], sources[1].replace('path, modifiedContent', 'path, unknownContent'));
            }

            const scripts = join(root, 'scripts');
            await mkdir(scripts);

            for (const name of [
                'dev.mjs',
                'patch-sdk-compatibility.mjs',
                'patch-observer-continuation.mjs',
                'patch-workspace-model-path.mjs',
                'patch-workspace-host-lsp.mjs',
                'copy-builtin-agents.mjs',
            ]) {
                await writeFile(join(scripts, name), await readFile(new URL(`../scripts/${name}`, import.meta.url)));
            }

            const agents = join(root, 'src/runtime/prompts/agents');
            await mkdir(agents, { recursive: true });

            for (const name of ['agent', 'ask', 'plan', 'explorer', 'generic']) {
                await copyFile(
                    new URL(`../src/runtime/prompts/agents/${name}.agent.md`, import.meta.url),
                    join(agents, `${name}.agent.md`),
                );
            }

            const { scripts: commands } = JSON.parse(await readFile(new URL('../package.json', import.meta.url)));
            await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: commands }));
            // Stop at the external server/compiler boundary: no ports, watchers,
            // Electron, or application processes are started by these probes.
            const probe = `import { readFileSync } from 'node:fs';
for (const file of ['src-a.js', 'src-b.cjs']) {
    const source = readFileSync('node_modules/@mastra/memory/dist/' + file, 'utf8');
    for (const field of ['currentTask', 'suggestedResponse', 'threadTitle']) {
        if (!source.includes('?? previousOmMetadata?.' + field)) throw new Error('UNPATCHED_RUNTIME');
    }
}
for (const { name, original, expected, writeArgument } of ${JSON.stringify(workspaceLayouts)}) {
    const source = readFileSync('node_modules/@mastra/core/dist/' + name, 'utf8');
    if (!source.includes(expected) || source.includes(original)) throw new Error('UNPATCHED_WORKSPACE_RECEIPT');
    if (!source.includes('function getEditDiagnosticsText(workspace, filePath, content, requestContext)') ||
        !source.includes('await workspace.resolveHostLspPath(filePath, requestContext)') ||
        !source.includes('await workspace.resolveHostLspPath(filePath, context?.requestContext)')) {
        throw new Error('UNPATCHED_WORKSPACE_LSP');
    }
    for (const args of ['path, modifiedContent', 'path, result.content', writeArgument + ', content']) {
        if (!source.includes('getEditDiagnosticsText(workspace, ' + args + ', context?.requestContext)')) {
            throw new Error('UNPATCHED_WORKSPACE_EDIT_DIAGNOSTICS');
        }
    }
}
console.log('PATCHED_STARTUP_BOUNDARY');
process.exit(0);
`;

            await mkdir(join(root, 'node_modules/vite'));
            await writeFile(
                join(root, 'node_modules/vite/package.json'),
                JSON.stringify({ type: 'module', exports: './index.js' }),
            );
            await writeFile(
                join(root, 'node_modules/vite/index.js'),
                `export async function createServer() {\n${probe.replace("import { readFileSync } from 'node:fs';", '')}\n}\nimport { readFileSync } from 'node:fs';\n`,
            );
            await mkdir(join(root, 'node_modules/.bin'));
            await writeFile(join(root, 'node_modules/.bin/tsc'), `#!/usr/bin/env node\n${probe}`, { mode: 0o755 });
            const args = [
                'run',
                mode === 'dev-shell' ? 'dev' : mode,
                ...(mode === 'dev-shell' ? ['--', '--shell'] : []),
            ];
            // Exercise the installed npm command, as in the documented workflow.
            // eslint-disable-next-line sonarjs/no-os-command-from-path
            const outcome = spawnSync('npm', args, { cwd: root, encoding: 'utf8', timeout: 30_000 });
            assert.equal(outcome.error, undefined);

            if (!error) {
                assert.equal(outcome.status, 0, outcome.stderr);
                assert.match(outcome.stdout, /PATCHED_STARTUP_BOUNDARY/);

                const patched = await Promise.all(files.map((file) => readFile(file, 'utf8')));
                // Re-enter through the same documented command, not a direct patch.
                // eslint-disable-next-line sonarjs/no-os-command-from-path
                const again = spawnSync('npm', args, { cwd: root, encoding: 'utf8', timeout: 30_000 });
                assert.equal(again.error, undefined);
                assert.equal(again.status, 0, again.stderr);
                assert.match(again.stdout, /PATCHED_STARTUP_BOUNDARY/);
                assert.deepEqual(await Promise.all(files.map((file) => readFile(file, 'utf8'))), patched);

                for (const name of ['agent', 'ask', 'plan', 'explorer', 'generic']) {
                    assert.deepEqual(
                        await readFile(join(root, `dist/runtime/prompts/agents/${name}.agent.md`)),
                        await readFile(join(agents, `${name}.agent.md`)),
                    );
                }
            } else {
                assert.notEqual(outcome.status, 0);
                assert.match(outcome.stderr, error);
                assert.doesNotMatch(outcome.stdout, /PATCHED_STARTUP_BOUNDARY/);
            }
        }
    });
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
    const { files, run } = await fixture(t, '1.46.0');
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

test('the workspace compatibility patch updates both module formats and is idempotent', async (t) => {
    const { root } = await fixture(t);
    const { files, expected, run } = await workspaceFixture(root);
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual(await Promise.all(files.map((file) => readFile(file, 'utf8'))), expected);
    const again = run();
    assert.equal(again.status, 0, again.stderr);
    assert.deepEqual(await Promise.all(files.map((file) => readFile(file, 'utf8'))), expected);
});

test('an unknown workspace SDK version fails without changing either module', async (t) => {
    const { root } = await fixture(t);
    const { files, sources, run } = await workspaceFixture(root, '1.92.0');
    const result = run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Revalidate the workspace model path compatibility patch/);
    assert.deepEqual(await Promise.all(files.map((file) => readFile(file, 'utf8'))), sources);
});

test('an unexpected second workspace module layout fails before modifying the valid first module', async (t) => {
    const { root } = await fixture(t);
    const { files, sources, run } = await workspaceFixture(root);
    const invalid = sources[1].replace('filesystem.resolveAbsolutePath', 'filesystem.unknownPath');
    await writeFile(files[1], invalid);
    const result = run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Unexpected workspace write receipt layout/);
    assert.deepEqual(await Promise.all(files.map((file) => readFile(file, 'utf8'))), [sources[0], invalid]);
});
