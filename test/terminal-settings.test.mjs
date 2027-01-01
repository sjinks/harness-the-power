import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SettingsStore } from '../dist/runtime/settings.js';
import { TerminalSessions } from '../dist/electron/terminal.js';

const defaults = {
    terminalIgnoreBracketedPasteMode: false,
    terminalDefaultShell: '',
    terminalInheritEnvironment: true,
    terminalCopyOnSelection: false,
};

async function settingsFile(t) {
    const directory = await mkdtemp(join(tmpdir(), 'htp-terminal-settings-'));
    t.after(() => rm(directory, { recursive: true, force: true }));

    return join(directory, 'settings.json');
}

function terminalPreferences(settings) {
    return Object.fromEntries(Object.keys(defaults).map((key) => [key, settings[key]]));
}

test('missing terminal preferences preserve existing terminal behavior', async (t) => {
    const settings = new SettingsStore(await settingsFile(t));
    assert.deepEqual(terminalPreferences(settings.get()), defaults);
});

test('terminal preferences persist independently and normalize the shell executable', async (t) => {
    const file = await settingsFile(t);
    const settings = new SettingsStore(file);
    const values = {
        terminalIgnoreBracketedPasteMode: true,
        terminalDefaultShell: '  /custom shell/bin/sh  ',
        terminalInheritEnvironment: false,
        terminalCopyOnSelection: true,
    };

    for (const [key, value] of Object.entries(values)) {
        settings.update({ [key]: value });
    }

    assert.deepEqual(terminalPreferences(new SettingsStore(file).get()), {
        ...values,
        terminalDefaultShell: '/custom shell/bin/sh',
    });
    settings.update(defaults);
    assert.deepEqual(terminalPreferences(new SettingsStore(file).get()), defaults);
});

test('invalid terminal patches reject atomically without notifying or writing', async (t) => {
    const file = await settingsFile(t);
    const settings = new SettingsStore(file);
    settings.update({ terminalCopyOnSelection: true });
    const previous = settings.get();
    const saved = await readFile(file, 'utf8');
    let notifications = 0;
    settings.onChange(() => {
        notifications += 1;
    });
    const invalid = [
        { terminalIgnoreBracketedPasteMode: 'true' },
        { terminalInheritEnvironment: 0 },
        { terminalCopyOnSelection: null },
        { terminalDefaultShell: 42 },
        { terminalDefaultShell: '/bin/sh\0argument' },
        { terminalDefaultShell: 's'.repeat(4097) },
    ];

    for (const patch of invalid) {
        assert.throws(() => settings.update({ permissionPreset: 'allow-all', ...patch }), { status: 400 });
        assert.strictEqual(settings.get(), previous);
        assert.equal(await readFile(file, 'utf8'), saved);
    }

    assert.equal(notifications, 0);
});

test('invalid saved terminal values fall back individually without discarding valid preferences', async (t) => {
    const file = await settingsFile(t);
    await writeFile(
        file,
        JSON.stringify({
            terminalIgnoreBracketedPasteMode: 'true',
            terminalDefaultShell: '/bin/sh\0argument',
            terminalInheritEnvironment: false,
            terminalCopyOnSelection: true,
        }),
    );
    assert.deepEqual(terminalPreferences(new SettingsStore(file).get()), {
        ...defaults,
        terminalInheritEnvironment: false,
        terminalCopyOnSelection: true,
    });
});

test('shell executable accepts the length boundary and whitespace restores platform selection', async (t) => {
    const settings = new SettingsStore(await settingsFile(t));
    settings.update({ terminalDefaultShell: 's'.repeat(4096) });
    assert.equal(settings.get().terminalDefaultShell, 's'.repeat(4096));
    settings.update({ terminalDefaultShell: '   ' });
    assert.equal(settings.get().terminalDefaultShell, '');
});

test('terminal startup uses the selected shell and excludes application environment on opt-out', (t) => {
    const require = createRequire(import.meta.url);
    const modulePath = require.resolve('node-pty');
    const previous = require.cache[modulePath];
    const calls = [];
    // Replace only the native process boundary: observe the executable and exact
    // environment delivered to the child without launching an interactive shell.
    require.cache[modulePath] = {
        exports: {
            spawn(shell, args, options) {
                calls.push({ shell, args, options });

                return { onData() {}, onExit() {}, kill() {} };
            },
        },
    };
    t.after(() => {
        if (previous) {
            require.cache[modulePath] = previous;
        } else {
            delete require.cache[modulePath];
        }
    });
    const sessions = new TerminalSessions();
    const sender = { id: 1, isDestroyed: () => false, send() {} };
    const start = (extra) =>
        sessions.handle(sender, {
            id: randomUUID(),
            type: 'start',
            cols: 80,
            rows: 24,
            ...extra,
        });

    start({ shell: '/custom shell/bin/sh', inheritEnvironment: false });
    assert.equal(calls[0].shell, '/custom shell/bin/sh');
    assert.deepEqual(calls[0].args, []);
    const isolated = { COLORTERM: 'truecolor', TERM_PROGRAM: 'Harness the Power' };

    if (process.platform === 'win32' && process.env.SystemRoot) {
        isolated.SystemRoot = process.env.SystemRoot;
    }

    assert.deepEqual(calls[0].options.env, isolated);
    start({ shell: '', inheritEnvironment: true });
    assert.equal(
        calls[1].shell,
        process.platform === 'win32' ? (process.env.ComSpec ?? 'cmd.exe') : (process.env.SHELL ?? '/bin/sh'),
    );
    const inherited = { ...process.env, COLORTERM: 'truecolor', TERM_PROGRAM: 'Harness the Power' };
    delete inherited.ELECTRON_RUN_AS_NODE;
    assert.deepEqual(calls[1].options.env, inherited);
    start({});
    assert.deepEqual(calls[2].options.env, inherited);
    assert.throws(() => start({ shell: '/bin/sh\0argument' }), { name: 'ZodError' });
    assert.throws(() => start({ inheritEnvironment: 'false' }), { name: 'ZodError' });
    assert.equal(calls.length, 3);
    sessions.closeFor(sender.id);
});
