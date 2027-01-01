import './helpers/offline-sdk.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createWorkspaceTools } from '@mastra/core/workspace';
import { startRuntime } from '../dist/runtime/runtime.js';
import { SandboxBackendRegistry } from '../dist/runtime/sandbox-backends/registry.js';
import { SANDBOX_OWNER_CONTEXT } from '../dist/runtime/sandbox-backends/workspace-bindings.js';
import { WorkspaceManager } from '../dist/runtime/workspaces.js';
import { guardFetch } from './helpers/guarded-fetch.mjs';

async function fixture(t, defaultProfile) {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'htp-sandbox-runtime-')));
    const workspacePath = join(directory, 'project');
    const home = join(directory, 'home');
    await mkdir(join(workspacePath, '.github', 'agents'), { recursive: true });
    await mkdir(home);
    await writeFile(
        join(workspacePath, '.github', 'agents', 'reviewer.agent.md'),
        '---\nname: Reviewer\ndescription: Review the fixture\n---\nReview the fixture.\n',
    );
    const mappedPath = join(workspacePath, 'mapped.ts');
    const unmappedPath = join(workspacePath, 'unmapped.ts');
    await writeFile(mappedPath, 'const mapped = 1;');
    await writeFile(join(workspacePath, 'alias.ts'), 'const alias = 1;');
    await writeFile(unmappedPath, 'const unmapped = 2;');
    const outsidePath = join(directory, 'outside.ts');
    await writeFile(outsidePath, 'const outside = 3;');
    await writeFile(join(workspacePath, 'outside.ts'), 'const outside = 3;');

    const profiles = ['fork', 'unavailable', 'project-only'].map((name) => ({
        id: randomUUID(),
        name,
        image: 'fixture',
        mounts: [],
        env: {},
    }));
    const byName = Object.fromEntries(profiles.map((profile) => [profile.name, profile.id]));
    const previous = {};
    const env = {
        HOME: home,
        USERPROFILE: home,
        COPILOT_HOME: home,
        HTP_MOCK_MODEL: '1',
        OLLAMA_HOST: 'http://127.0.0.1:1',
    };

    for (const [key, value] of Object.entries(env)) {
        previous[key] = process.env[key];
        process.env[key] = value;
    }

    const unexpected = [];
    t.mock.method(
        globalThis,
        'fetch',
        guardFetch(fetch, (message) => unexpected.push(message)),
    );

    // Internal test adapter only: a unique local filesystem and real SDK command
    // sandbox per fork fixture binding, so mistaken owner selection cannot see
    // a marker written by the owning chat. No Docker daemon is contacted.
    const create = SandboxBackendRegistry.prototype.create;
    const created = [];
    t.mock.method(SandboxBackendRegistry.prototype, 'create', function (id, context, config) {
        if (id !== 'htp.docker') {
            return create.call(this, id, context, config);
        }

        const root = config.name === 'fork' ? mkdtempSync(join(directory, 'binding-')) : workspacePath;
        const binding = create.call(
            this,
            'htp.local',
            { ...context, workspacePath: root, externalFolders: () => [] },
            undefined,
        );

        if (config.name === 'project-only') {
            const resolve = binding.filesystem.resolveAbsolutePath.bind(binding.filesystem);

            binding.filesystem.resolveAbsolutePath = (path) => {
                if (path === 'unmapped.ts') {
                    return undefined;
                }

                if (path === 'alias.ts') {
                    return mappedPath;
                }

                return path === 'outside.ts' ? outsidePath : resolve(path);
            };
        }

        created.push({ owner: context.owner, binding });

        return {
            ...binding,
            filePolicy: {
                isolation: 'isolated',
                temporaryAccess: 'none',
                hostLsp: config.name === 'project-only' ? 'project-only' : 'unavailable',
            },
        };
    });

    let runtime;
    t.after(async () => {
        try {
            await runtime?.shutdown();
        } finally {
            for (const [key, value] of Object.entries(previous)) {
                if (value === undefined) {
                    delete process.env[key];
                } else {
                    process.env[key] = value;
                }
            }

            await rm(directory, { recursive: true, force: true });
        }

        assert.deepEqual(unexpected, []);
    });

    runtime = await startRuntime({
        token: 'sandbox-runtime-fixture',
        rendererOrigin: 'http://localhost',
        dataDir: directory,
        appRoot: directory,
        testProviderCatalogEnabled: true,
    });
    const { workspaces, settings } = runtime.services;
    settings.update({
        dockerSandboxes: {
            profiles,
            assignments: defaultProfile ? [{ workspacePath, profileId: byName[defaultProfile] }] : [],
        },
    });
    const workspace = await workspaces.open(workspacePath, { trusted: true });

    const openSession = async (name) => {
        const chat = await workspaces.createSession({
            workspacePath,
            modelId: 'mock/scripted',
            permissions: 'allow-all',
            sandboxProfileId: name === null ? null : byName[name],
        });

        return WorkspaceManager.resume(workspace, chat.id);
    };

    return { runtime, workspace, workspaces, openSession, created, mappedPath, unmappedPath };
}

async function nativeTools(session, requestContext) {
    const context = {
        workspace: session.getWorkspace(),
        requestContext: requestContext ?? (await session.machinery.buildRequestContext()),
    };
    const tools = await createWorkspaceTools(context.workspace, { requestContext: context.requestContext });

    return { context, tools };
}

test('a native SDK fork uses the owning chat command and file binding, and retires with that chat', async (t) => {
    const { workspace, workspaces, openSession, created } = await fixture(t);
    const session = await openSession('fork');
    const { context, tools } = await nativeTools(session);
    const ownerSandbox = await context.workspace.resolveSandbox({ requestContext: context.requestContext });
    const marker = 'owning chat scratch marker';
    const command = { command: "node -p \"require('node:fs').readFileSync('marker.txt','utf8')\"" };
    await tools.write_file.execute({ path: 'marker.txt', content: marker }, context);
    assert.match(await tools.view.execute({ path: 'marker.txt' }, context), /owning chat scratch marker/u);
    assert.equal((await tools.execute_command.execute(command, context)).trimEnd(), marker);

    const resolve = context.workspace.resolveFilesystem.bind(context.workspace);
    const forkContexts = [];
    t.mock.method(context.workspace, 'resolveFilesystem', async (options) => {
        if (options.requestContext.get('htpForkedSubagent')) {
            forkContexts.push(options.requestContext);
        }

        return resolve(options);
    });
    await session.sendMessage({ content: '[mock:forked-tool-feedback]', untilIdle: true });
    assert.ok(forkContexts.length > 0, 'the real SDK fork resolved its workspace filesystem');
    const fork = await nativeTools(session, forkContexts[0]);
    assert.equal(context.requestContext.get(SANDBOX_OWNER_CONTEXT), undefined, 'the parent context is unchanged');
    assert.equal(fork.context.requestContext.get(SANDBOX_OWNER_CONTEXT).sandboxThreadId, session.identity.getId());
    assert.notEqual(fork.context.requestContext.get('controller').threadId, session.identity.getId());
    const forkSandbox = await fork.context.workspace.resolveSandbox({ requestContext: fork.context.requestContext });
    assert.equal(forkSandbox, ownerSandbox, 'the fork and its chat must share the exact command binding');
    assert.match(await fork.tools.view.execute({ path: 'marker.txt' }, fork.context), /owning chat scratch marker/u);
    assert.equal((await fork.tools.execute_command.execute(command, fork.context)).trimEnd(), marker);
    assert.equal(created.length, 1, 'the transcript fork must not allocate another sandbox');

    await workspaces.setChatSandbox(workspace, session.identity.getId(), 'workspace');
    await assert.rejects(fork.tools.view.execute({ path: 'marker.txt' }, fork.context), /retired or changed/u);
    await assert.rejects(fork.tools.execute_command.execute(command, fork.context), /retired or changed/u);
});

test('a delegated native read cannot fall back to a sibling sandbox with the same profile', async (t) => {
    const { openSession, created } = await fixture(t);
    const sibling = await openSession('fork');
    const siblingNative = await nativeTools(sibling);
    const marker = 'separate container marker';
    await siblingNative.tools.write_file.execute({ path: 'notes.txt', content: marker }, siblingNative.context);
    assert.match(
        await siblingNative.tools.view.execute({ path: 'notes.txt' }, siblingNative.context),
        /separate container marker/u,
    );

    const parent = await openSession('fork');
    const parentNative = await nativeTools(parent);
    await assert.rejects(parentNative.tools.view.execute({ path: 'notes.txt' }, parentNative.context), {
        name: 'FileNotFoundError',
    });
    assert.equal(created.length, 2, 'the same profile must allocate independent bindings');

    const events = [];
    const unsubscribe = parent.subscribe((event) => events.push(event));

    try {
        await parent.sendMessage({ content: '[mock:generic-scratch-io] .', untilIdle: true });
    } finally {
        unsubscribe();
    }

    const completed = events.filter((event) => event.type === 'subagent_tool_end' && event.agentType === 'generic');
    assert.deepEqual(
        completed.map(({ subToolName, isError }) => [subToolName, isError]),
        [['view', true]],
    );
    assert.match(completed[0].subToolResult, /File not found/i);
    assert.equal(created.length, 2, 'delegation must not allocate a replacement binding');

    for (const { tools, context } of [parentNative, siblingNative]) {
        await assert.rejects(tools.view.execute({ path: 'delegated.txt' }, context), { name: 'FileNotFoundError' });
    }

    assert.match(
        await siblingNative.tools.view.execute({ path: 'notes.txt' }, siblingNative.context),
        /separate container marker/u,
    );
});

test('selected host-LSP policy and explicit project mappings gate native and custom tools', async (t) => {
    const { workspace, openSession, mappedPath } = await fixture(t);
    const nativeCalls = [];
    const diagnosticCalls = [];
    const editDiagnosticCalls = [];
    const hostLsp = workspace.built.workspace.lsp;
    assert.ok(hostLsp, 'the default workspace supports host LSP');
    t.mock.getter(workspace.built.workspace, 'lsp', () => ({
        root: hostLsp.root,
        prepareQuery: async (path) => {
            nativeCalls.push(path);

            return null;
        },
        getDiagnosticsMulti: async (path) => {
            diagnosticCalls.push(path);

            return [];
        },
        getDiagnostics: async (path) => {
            editDiagnosticCalls.push(path);

            return [];
        },
    }));

    async function inspect(session, path, match) {
        const { context, tools } = await nativeTools(session);
        const toolsets = await session.machinery.buildToolsets(context.requestContext);
        const diagnostics = Object.assign({}, ...Object.values(toolsets)).lsp_diagnostics;

        return {
            native: await tools.lsp_inspect.execute({ path, line: 1, match }, context),
            custom: await diagnostics.execute({ paths: [path] }, context),
        };
    }

    const unavailable = await openSession('unavailable');
    const denied = await inspect(unavailable, 'mapped.ts', 'const <<<mapped = 1;');
    assert.match(denied.native.error, /language servers are unavailable/i);
    assert.match(denied.custom.files[0].error, /language servers are unavailable/i);
    const raw = await nativeTools(unavailable);
    const plain = await raw.context.workspace.plainTools();
    const rawDenied = await plain.lsp_inspect.execute(
        { path: 'mapped.ts', line: 1, match: 'const <<<mapped = 1;' },
        raw.context,
    );

    assert.match(rawDenied.error, /language servers are unavailable/i);
    assert.deepEqual(nativeCalls, []);
    assert.deepEqual(diagnosticCalls, []);

    const project = await openSession('project-only');
    const unmapped = await inspect(project, 'unmapped.ts', 'const <<<unmapped = 2;');
    assert.match(unmapped.native.error, /mapped host path/i);
    assert.match(unmapped.custom.files[0].error, /mapped host path/i);
    const outside = await inspect(project, 'outside.ts', 'const <<<outside = 3;');
    assert.match(outside.native.error, /mapped host path in the project/i);
    assert.match(outside.custom.files[0].error, /mapped host path in the project/i);
    assert.deepEqual(nativeCalls, []);
    assert.deepEqual(diagnosticCalls, []);

    const mapped = await inspect(project, 'mapped.ts', 'const <<<mapped = 1;');
    assert.match(mapped.native.error, /No language server available/u);
    assert.deepEqual(mapped.custom.files[0], { path: 'mapped.ts', diagnostics: [] });
    assert.deepEqual(nativeCalls, [mappedPath]);
    assert.deepEqual(diagnosticCalls, [mappedPath]);

    // Native write/edit tools also collect automatic LSP diagnostics. The edit
    // itself must succeed even when that selected policy denies host inspection.
    const unavailableEdit = await nativeTools(unavailable);
    const write = await unavailableEdit.tools.write_file.execute(
        { path: 'mapped.ts', content: 'const mapped = 4;' },
        unavailableEdit.context,
    );

    assert.match(write, /Wrote/u);
    assert.match(
        await unavailableEdit.tools.view.execute({ path: 'mapped.ts' }, unavailableEdit.context),
        /const mapped = 4;/u,
    );
    const edit = await unavailableEdit.tools.edit_file.execute(
        { path: 'mapped.ts', old_string: '4', new_string: '5' },
        unavailableEdit.context,
    );

    assert.match(edit, /Replaced/u);
    assert.deepEqual(editDiagnosticCalls, []);

    const projectEdit = await nativeTools(project);
    assert.match(
        await projectEdit.tools.write_file.execute(
            { path: 'unmapped.ts', content: 'const unmapped = 3;' },
            projectEdit.context,
        ),
        /Wrote/u,
    );
    assert.match(
        await projectEdit.tools.view.execute({ path: 'unmapped.ts' }, projectEdit.context),
        /const unmapped = 3;/u,
    );
    assert.deepEqual(editDiagnosticCalls, []);

    const local = await openSession();
    const localEdit = await nativeTools(local);
    assert.match(
        await localEdit.tools.write_file.execute(
            { path: 'mapped.ts', content: 'const mapped = 6;' },
            localEdit.context,
        ),
        /Wrote/u,
    );
    assert.deepEqual(editDiagnosticCalls, [mappedPath]);
});

for (const defaultProfile of [undefined, 'unavailable', 'project-only']) {
    test(`editor LSP uses the workspace default mapping (${defaultProfile ?? 'Local'}) without affecting chat overrides`, async (t) => {
        const { runtime, workspace, openSession, mappedPath } = await fixture(t, defaultProfile);
        const hostLsp = workspace.built.workspace.lsp;
        assert.ok(hostLsp, 'the LSP manager is shared with eligible chat overrides');
        const diagnostics = [];
        const inspections = [];
        const changes = [];
        const closes = [];
        t.mock.getter(workspace.built.workspace, 'lsp', () => ({
            root: hostLsp.root,
            getDiagnosticsMulti: async (path) => {
                diagnostics.push(path);

                return [];
            },
            prepareQuery: async (path) => {
                inspections.push(path);

                // The native Local override uses this no-server result. The
                // eligible editor queries exercise actual client dispatch.
                if (defaultProfile === 'unavailable') {
                    return null;
                }

                return {
                    uri: pathToFileURL(path).href,
                    client: {
                        notifyChange: (file) => changes.push(file),
                        notifyClose: (file) => closes.push(file),
                        queryHover: async () => ({ contents: 'mapped hover' }),
                        queryDefinition: async (uri) => ({
                            uri,
                            range: { start: { line: 0, character: 6 } },
                        }),
                    },
                    release: () => undefined,
                };
            },
        }));

        const query = async (kind, path) => {
            const response = await fetch(runtime.url + '/htp/lsp/query', {
                method: 'POST',
                headers: {
                    Authorization: 'Bearer sandbox-runtime-fixture',
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    kind,
                    path,
                    workspacePath: workspace.path,
                    content: 'const mapped = 1;',
                    line: 1,
                    character: 7,
                }),
            });

            assert.equal(response.status, 200);

            return response.json();
        };

        if (defaultProfile === 'unavailable') {
            for (const kind of ['diagnostics', 'hover', 'definition']) {
                const denied = await query(kind, 'mapped.ts');
                assert.equal(denied.kind, 'error');
                assert.match(denied.message, /language servers are unavailable/i);
            }

            assert.deepEqual(diagnostics, []);
            assert.deepEqual(inspections, []);

            // The unavailable workspace default must not globally disable the
            // shared manager, because an explicit Local chat still uses it.
            const local = await openSession(null);
            const { tools, context } = await nativeTools(local);
            const result = await tools.lsp_inspect.execute(
                { path: 'mapped.ts', line: 1, match: 'const <<<mapped = 1;' },
                context,
            );

            assert.match(result.error, /No language server available/u);
            assert.deepEqual(inspections, [mappedPath]);

            return;
        }

        if (defaultProfile === 'project-only') {
            for (const kind of ['diagnostics', 'hover', 'definition']) {
                for (const path of ['unmapped.ts', 'outside.ts']) {
                    const denied = await query(kind, path);
                    assert.equal(denied.kind, 'error');
                    assert.match(denied.message, /mapped host path/i);
                }
            }

            assert.deepEqual(diagnostics, []);
            assert.deepEqual(inspections, []);
        }

        // A distinct lexical editor path maps to another real project file:
        // authorizing the path but discarding the returned mapping must fail.
        const editorPath = defaultProfile === 'project-only' ? 'alias.ts' : 'mapped.ts';
        assert.deepEqual(await query('diagnostics', editorPath), { kind: 'diagnostics', diagnostics: [] });
        assert.deepEqual(await query('hover', editorPath), { kind: 'hover', hover: 'mapped hover' });
        assert.deepEqual(await query('definition', editorPath), {
            kind: 'definition',
            locations: [{ path: mappedPath, line: 1, character: 7 }],
        });
        assert.deepEqual(diagnostics, [mappedPath]);
        assert.deepEqual(inspections, [mappedPath, mappedPath]);
        assert.deepEqual(changes, [mappedPath, mappedPath]);
        assert.deepEqual(closes, [mappedPath, mappedPath]);
    });
}
