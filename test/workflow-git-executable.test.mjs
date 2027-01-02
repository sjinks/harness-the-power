import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { resolveGitExecutable } from '../dist/runtime/workflows/git-executable.js';
import { repositoryPreflight } from '../dist/runtime/workflows/repository-preflight.js';

test('preflight uses only canonical host PATH Git, not a workspace executable, even on Windows', async (t) => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'htp-workflow-git-')));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const root = join(directory, 'workspace');
    await mkdir(root);
    const trusted = await resolveGitExecutable(root);
    assert.ok(trusted, 'CI provides an installed Git executable on the host PATH');
    const git = (...args) => execFileSync(trusted, ['-C', root, ...args], { cwd: directory, encoding: 'utf8' }).trim();
    git('init', '-b', 'main');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    await writeFile(join(root, 'file.txt'), 'original');
    git('add', 'file.txt');
    git('commit', '-m', 'initial');
    const expectedCommit = git('rev-parse', 'HEAD');
    const marker = join(directory, 'workspace-executable-ran');
    const imposter = join(root, process.platform === 'win32' ? 'git.exe' : 'git');

    if (process.platform === 'win32') {
        // A real, harmless executable, not a .cmd file. If the Windows cwd/PATH
        // lookup selects it rather than installed Git, the test fails.
        await copyFile(process.execPath, imposter);
    } else {
        await writeFile(imposter, `#!/bin/sh\nprintf ran > "${marker}"\nexit 1\n`);
        await chmod(imposter, 0o700);
    }

    const alias = join(directory, 'alias');
    await symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const onlyWorkspace = [
        '',
        '.',
        'relative',
        ...(process.platform === 'win32' ? ['\\tools', 'C:git'] : []),
        root,
        alias,
    ].join(delimiter);

    assert.equal(await resolveGitExecutable(root, onlyWorkspace), undefined);
    const hostPath = process.env.PATH;

    try {
        process.env.PATH = onlyWorkspace;
        await assert.rejects(
            repositoryPreflight(root, new AbortController().signal, () => {}, directory),
            /No trusted Git executable/,
        );
        process.env.PATH = [onlyWorkspace, dirname(trusted)].join(delimiter);
        assert.equal(await resolveGitExecutable(root), trusted);
        const artifact = await repositoryPreflight(root, new AbortController().signal, () => {}, directory);
        assert.equal(artifact.branch, 'main');
        assert.equal(artifact.commit, expectedCommit);
        assert.equal(artifact.untrackedPaths, 1);
        await assert.rejects(readFile(marker), { code: 'ENOENT' });
    } finally {
        if (hostPath === undefined) {
            delete process.env.PATH;
        } else {
            process.env.PATH = hostPath;
        }
    }
});

test(
    'restricted Git receives private regular files and a private home, not device or user config paths',
    { skip: process.platform === 'win32' },
    async (t) => {
        const directory = await realpath(await mkdtemp(join(tmpdir(), 'htp-workflow-git-config-')));
        t.after(() => rm(directory, { recursive: true, force: true }));
        const root = join(directory, 'workspace');
        const tools = join(directory, 'tools');
        await mkdir(root);
        await mkdir(tools);
        const trusted = await resolveGitExecutable(root);
        assert.ok(trusted);
        execFileSync(trusted, ['init', '-b', 'main', root], { cwd: directory });
        const wrapper = join(tools, 'git');
        const quotedGit = "'" + trusted.replaceAll("'", "'\\''") + "'";
        const program = [
            '#!/bin/sh',
            'case "$GIT_CONFIG_GLOBAL" in "$PWD/"*) ;; *) exit 91;; esac',
            'case "$GIT_CONFIG_SYSTEM" in "$PWD/"*) ;; *) exit 92;; esac',
            '[ -f "$GIT_CONFIG_GLOBAL" ] && [ ! -s "$GIT_CONFIG_GLOBAL" ] || exit 93',
            '[ -f "$GIT_CONFIG_SYSTEM" ] && [ ! -s "$GIT_CONFIG_SYSTEM" ] || exit 94',
            '[ "$HOME" = "$PWD" ] && [ "$XDG_CONFIG_HOME" = "$PWD" ] || exit 95',
            '[ "$GIT_CONFIG_NOSYSTEM" = 1 ] && [ -z "$HTP_SYNTHETIC_KEY" ] || exit 96',
            'seen_excludes=0; seen_attributes=0; seen_hooks=0',
            'for arg in "$@"; do',
            '  case "$arg" in',
            '    core.excludesFile="$GIT_CONFIG_GLOBAL") seen_excludes=1;;',
            '    core.attributesFile="$GIT_CONFIG_GLOBAL") seen_attributes=1;;',
            '    core.excludesFile=*|core.attributesFile=*) exit 97;;',
            '    core.hooksPath="$PWD/empty-hooks") [ -d "$PWD/empty-hooks" ] || exit 98; seen_hooks=1;;',
            '    core.hooksPath=*) exit 99;;',
            '  esac',
            'done',
            '[ "$seen_excludes" = 1 ] || exit 101',
            '[ "$seen_attributes" = 1 ] || exit 102',
            '[ "$seen_hooks" = 1 ] || exit 103',
            'for hook in "$PWD/empty-hooks"/* "$PWD/empty-hooks"/.[!.]* "$PWD/empty-hooks"/..?*; do',
            '  [ ! -e "$hook" ] && [ ! -L "$hook" ] || exit 104',
            'done',
            'exec ' + quotedGit + ' "$@"',
            '',
        ].join('\n');

        await writeFile(wrapper, program, { mode: 0o700 });
        const hostPath = process.env.PATH;
        const previousKey = process.env.HTP_SYNTHETIC_KEY;

        try {
            process.env.PATH = tools;
            process.env.HTP_SYNTHETIC_KEY = 'fixture-only';
            const run = () => repositoryPreflight(root, new AbortController().signal, () => {}, directory);
            const artifact = await run();
            assert.equal(artifact.branch, 'main');
            await writeFile(wrapper, '#!/bin/sh\nprintf "fixture stderr must not escape\\n" >&2\nexit 47\n');
            await assert.rejects(
                run(),
                (error) => error.message === 'Git object-format inspection failed (exit code 47).',
            );
            await writeFile(wrapper, '#!/bin/sh\nprintf "unsupported-format\\n"\n');
            await assert.rejects(run(), /does not support this Git object format/);
        } finally {
            if (hostPath === undefined) delete process.env.PATH;
            else process.env.PATH = hostPath;
            if (previousKey === undefined) delete process.env.HTP_SYNTHETIC_KEY;
            else process.env.HTP_SYNTHETIC_KEY = previousKey;
        }
    },
);
