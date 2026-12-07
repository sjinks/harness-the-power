import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('native rename launcher propagates Electron startup failure and removes its temporary profile', (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'htp-native-launcher-'));
    t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
    // Electron's Node mode has no app API: force a genuine child startup failure without a display or a fake process.
    const result = spawnSync(
        process.execPath,
        [fileURLToPath(new URL('./desktop-native-rename.mjs', import.meta.url))],
        {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', TMPDIR: directory, TMP: directory, TEMP: directory },
            encoding: 'utf8',
            timeout: 20000,
        },
    );
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(readdirSync(directory), []);
});
