import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startRuntime } from '../../dist/runtime/runtime.js';
import { WorkspaceManager } from '../../dist/runtime/workspaces.js';
import { guardFetch } from './guarded-fetch.mjs';

export async function fixture(t, setup) {
    const directory = await mkdtemp(join(tmpdir(), 'htp-automation-dispatch-'));
    const path = join(directory, 'workspace');
    await mkdir(path);
    const env = {
        HOME: directory,
        COPILOT_HOME: directory,
        HTP_MOCK_MODEL: '1',
        OLLAMA_HOST: 'http://127.0.0.1:1',
    };
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    const unexpected = [];
    t.mock.method(
        globalThis,
        'fetch',
        guardFetch(globalThis.fetch, (message) => unexpected.push(message)),
    );
    let runtime;
    t.after(async () => {
        try {
            await runtime?.shutdown();
            assert.deepEqual(unexpected, []);
        } finally {
            await rm(directory, { recursive: true, force: true });

            for (const [key, value] of Object.entries(previous)) {
                if (value === undefined) {
                    delete process.env[key];
                } else {
                    process.env[key] = value;
                }
            }
        }
    });
    const start = () =>
        startRuntime({
            token: 'automation-fixture',
            rendererOrigin: 'http://localhost',
            dataDir: directory,
            appRoot: directory,
            testProviderCatalogEnabled: true,
        });

    await setup?.({ directory, path });
    runtime = await start();
    const manager = runtime.services.workspaces;
    const workspace = await manager.open(path, { trusted: true });
    const created = await manager.createSession({ workspacePath: path, modelId: 'mock/scripted' });
    const session = await workspace.built.controller.getSession(created.id);
    assert.ok(session);

    const restart = async () => {
        await runtime.shutdown();
        runtime = await start();
        const next = runtime.services.workspaces;
        const opened = await next.open(path, { trusted: true });

        return {
            runtime,
            manager: next,
            workspace: opened,
            session: await WorkspaceManager.resume(opened, created.id),
        };
    };

    return { runtime, manager, workspace, path, session, threadId: created.id, restart };
}
