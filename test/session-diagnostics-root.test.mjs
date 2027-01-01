import assert from 'node:assert/strict';
import fs, { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startRuntime } from '../dist/runtime/runtime.js';

test(
    'runtime pins its data directory before export and releases the trusted descriptor on shutdown',
    { skip: process.platform !== 'linux' },
    async (t) => {
        const home = await mkdtemp(join(tmpdir(), 'htp-diagnostic-root-'));
        const workspacePath = join(home, 'workspace');
        const dataDir = join(workspacePath, '.runtime');
        await mkdir(workspacePath);
        const env = { HOME: home, COPILOT_HOME: home, HTP_MOCK_MODEL: '1' };
        const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
        Object.assign(process.env, env);
        let runtime;
        t.after(async () => {
            await runtime?.shutdown();
            await rm(home, { recursive: true, force: true });

            for (const [key, value] of Object.entries(previous)) {
                if (value === undefined) {
                    delete process.env[key];
                } else {
                    process.env[key] = value;
                }
            }
        });
        // External provider catalog discovery is unrelated to local attachment confinement.
        t.mock.method(globalThis, 'fetch', async () => globalThis.Response.json({ providers: {} }));
        const open = fs.open;
        let trustedHandle;
        // Observe the real initialization descriptor; all descriptor checks and I/O remain native.
        const mocked = t.mock.method(fs, 'open', async (path, ...args) => {
            const handle = await open(path, ...args);

            if (!trustedHandle && String(path).endsWith('/.runtime')) {
                trustedHandle = handle;
            }

            return handle;
        });

        syncBuiltinESMExports();
        t.after(() => {
            mocked.mock.restore();
            syncBuiltinESMExports();
        });
        runtime = await startRuntime({
            token: 'diagnostic-root-fixture',
            rendererOrigin: 'http://localhost',
            dataDir,
            appRoot: home,
        });
        assert.ok(trustedHandle, 'the runtime must pin the directory during startup, before any export');
        const manager = runtime.services.workspaces;
        const workspace = await manager.open(workspacePath, { trusted: true });
        const session = await manager.createSession({ workspacePath, modelId: 'mock/scripted' });
        await writeFile(join(dataDir, 'credential'), 'DO_NOT_EXPORT_INITIALIZED_RUNTIME');
        await writeFile(join(workspacePath, 'safe.txt'), 'SAFE_LOCAL_ATTACHMENT');
        const memory = await runtime.mastra.getStorage().getStore('memory');
        await memory.saveMessages({
            messages: [
                {
                    id: 'runtime-attachment',
                    threadId: session.id,
                    resourceId: workspace.resourceId,
                    role: 'user',
                    createdAt: new Date('2026-01-01T00:00:00Z'),
                    content: {
                        format: 2,
                        parts: [
                            { type: 'file', url: './moved-runtime/credential' },
                            { type: 'file', url: './safe.txt' },
                            { type: 'file', url: 'data:text/plain;base64,U0FGRQ==' },
                        ],
                    },
                },
            ],
        });
        const before = await manager.sessionDiagnostics(workspace, session.id, 'fixture');
        assert.equal(before.assets.find((asset) => asset.source === './safe.txt').status, 'embedded');
        await trustedHandle.stat();
        await rename(dataDir, join(workspacePath, 'moved-runtime'));
        await mkdir(dataDir);
        const after = await manager.sessionDiagnostics(workspace, session.id, 'fixture');

        for (const source of ['./moved-runtime/credential', './safe.txt']) {
            const asset = after.assets.find((asset) => asset.source === source);
            assert.equal(asset.status, 'missing', source);
            assert.equal(asset.data, undefined, source);
        }

        assert.equal(after.assets.find((asset) => asset.source.startsWith('data:')).data, 'U0FGRQ==');
        assert.deepEqual(after.sessions[0].messages, before.sessions[0].messages);
        await trustedHandle.stat();
        await runtime.shutdown();
        await assert.rejects(trustedHandle.stat(), { code: 'EBADF' });
    },
);
