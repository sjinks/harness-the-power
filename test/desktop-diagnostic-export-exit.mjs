// Run with Node; additional arguments are passed to Electron (for example --ozone-platform=headless).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const electron = createRequire(import.meta.url)('electron');
const directory = await mkdtemp(join(tmpdir(), 'htp-desktop-exit-'));
const capture = join(directory, 'profile.txt');
const wrapper = join(directory, 'force-assertion.cjs');
const testScript = fileURLToPath(new URL('./desktop-diagnostic-export.cjs', import.meta.url));

try {
    // Force an assertion at the assertion-library boundary, not an alternate test
    // failure path. Observe cleanup immediately before the real exit API; Chromium
    // can recreate cache directories during its subsequent native shutdown.
    await writeFile(
        wrapper,
        `
        const fs = require('node:fs');
        const assert = require('node:assert/strict');
        const mkdtempSync = fs.mkdtempSync;
        fs.mkdtempSync = (prefix, ...args) => {
            const profile = mkdtempSync(prefix, ...args);
            if (String(prefix).includes('htp-diagnostic-composer-')) {
                fs.writeFileSync(${JSON.stringify(capture)}, profile);
            }
            return profile;
        };
        const { app } = require('electron');
        const exit = app.exit.bind(app);
        app.exit = (code) => {
            const profile = fs.readFileSync(${JSON.stringify(capture)}, 'utf8');
            if (fs.existsSync(profile)) {
                console.error('Profile still exists before app.exit');
                exit(2);
                return;
            }
            console.error('Profile cleaned before app.exit');
            exit(code);
        };
        assert.equal = () => assert.fail('Intentional Composer assertion failure');
        require(${JSON.stringify(testScript)});
    `,
    );
    await assert.rejects(
        promisify(execFile)(electron, [...process.argv.slice(2), wrapper], { timeout: 30_000 }),
        (error) => {
            assert.equal(error.code, 1, 'a real Composer assertion failure must exit unsuccessfully');
            assert.match(error.stderr, /Intentional Composer assertion failure/);
            assert.match(error.stderr, /Profile cleaned before app.exit/);

            return true;
        },
    );
    console.log('Composer assertion failures exit with status 1 after profile cleanup');
} finally {
    const profile = await readFile(capture, 'utf8').catch(() => undefined);

    if (profile) {
        await rm(profile, { recursive: true, force: true });
    }

    await rm(directory, { recursive: true, force: true });
}
