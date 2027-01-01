import './helpers/offline-sdk.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { guardFetch } from './helpers/guarded-fetch.mjs';

test('invalid connector registration rejects startup before allocating runtime databases', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'htp-connector-startup-'));
    const unexpected = [];
    t.mock.method(
        globalThis,
        'fetch',
        guardFetch(fetch, (message) => unexpected.push(message)),
    );
    t.after(async () => {
        await rm(root, { recursive: true, force: true });
        assert.deepEqual(unexpected, []);
    });

    // Replace only the trusted built-in factory at the module boundary before
    // importing the actual runtime; do not add a production injection seam.
    const connector = new URL('../dist/runtime/plugins/mergery.js', import.meta.url).href;
    const hook = registerHooks({
        load(url, context, nextLoad) {
            if (url === connector) {
                return {
                    format: 'module',
                    shortCircuit: true,
                    source: 'export const createMergeryConnector = () => ({ id: "invalid", channelSessionHooks: {} });',
                };
            }

            return nextLoad(url, context);
        },
    });

    t.after(() => hook.deregister());

    const { startRuntime } = await import('../dist/runtime/runtime.js');
    await assert.rejects(
        startRuntime({
            token: 'connector-startup-fixture',
            rendererOrigin: 'http://localhost',
            dataDir: root,
            appRoot: root,
            testProviderCatalogEnabled: true,
        }),
        /Invalid built-in plugin ID/u,
    );

    const entries = await readdir(root);
    assert.ok(
        entries.every((name) => !name.startsWith('htp.db') && !name.startsWith('htp-telemetry.db')),
        'invalid connector must fail before opening either runtime database',
    );
});
