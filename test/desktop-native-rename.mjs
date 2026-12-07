// Own the profile outside Electron so cleanup runs only after Chromium releases its files.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';

const directory = mkdtempSync(join(tmpdir(), 'htp-native-rename-'));
try {
    const result = spawnSync(
        electron,
        [fileURLToPath(new URL('./desktop-native-rename.cjs', import.meta.url)), directory],
        {
            stdio: 'inherit',
            timeout: 60000,
        },
    );
    if (result.error) {
        console.error(result.error);
    }
    process.exitCode = result.status ?? 1;
} finally {
    try {
        rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
        console.error('Could not remove the native rename fixture after Electron exited:', error);
        process.exitCode = 1;
    }
}
