// Unit tests of what the harness reads for Copilot hooks: the hook files, the `hooks` blocks of settings files,
// the hooks a custom agent declares, and the tool names their matchers are tested against. They import the built
// runtime.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { discoverAgents, discoverAgentsWithHooks } from '../dist/runtime/customizations/agents.js';
import { discoverCustomizations } from '../dist/runtime/customizations/index.js';
import {
    HOOKS_WAITING_FOR_TRUST,
    discoverHooks,
    effectiveHooks,
    hookEventOf,
    hookInfos,
    parseAgentHooks,
    parseHookEntry,
    claudeToolName,
    copilotToolName,
    policyHookDir,
    readHookFile,
    readInlineHooks,
    toolMatches,
} from '../dist/runtime/customizations/hooks.js';

const created = [];
/** A temporary folder, removed after the test. */
const tempDir = (prefix) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    created.push(dir);

    return dir;
};

afterEach(() => {
    for (const dir of created.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

const write = (base, relative, content) => {
    const file = join(base, relative);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));

    return file;
};

/** A command hook as the reader produces one. */
const command = (program, extra = {}) => ({
    event: 'preToolUse',
    vscodeFormat: false,
    timeoutMs: 5000,
    source: 'user',
    sourceFile: 'hooks.json',
    kind: 'command',
    field: 'bash',
    program,
    ...extra,
});

const emptySet = () => ({
    always: [],
    workspace: [],
    disabled: [],
    allDisabled: false,
    errors: [],
    dropped: [],
    files: [],
    dirs: [],
});

/** The regular expression a matcher compiles to, or `undefined` when the matcher is not one. */
const tryRegExp = (pattern) => {
    try {
        return new RegExp(`^(?:${pattern})$`);
    } catch {
        return undefined;
    }
};

describe('hook files', () => {
    let dir;
    let read;

    beforeEach(() => {
        dir = tempDir('htp-test-hooks-');
        read = (data, source = 'user') => readHookFile(write(dir, 'hooks.json', data), source);
    });

    it('reads command, HTTP and prompt hooks of a version 1 file', () => {
        const set = read({
            version: 1,
            hooks: {
                sessionStart: [{ type: 'prompt', prompt: '/expand' }, { command: 'echo hi' }],
                postToolUse: [
                    { type: 'http', url: 'https://hooks.example.com/x', headers: { 'X-Source': 'harness' } },
                    { exec: '/usr/bin/formatter', args: ['--fix'], cwd: 'scripts', timeout: 1.5 },
                ],
            },
        });

        assert.deepEqual([set.errors, set.dropped], [[], []]);
        assert.equal(set.always.length, 4);
        const [prompt, plain, http, exec] = set.always;
        assert.deepEqual({ kind: prompt.kind, prompt: prompt.prompt }, { kind: 'prompt', prompt: '/expand' });
        assert.deepEqual(
            { kind: plain.kind, field: plain.field, program: plain.program, timeoutMs: plain.timeoutMs },
            { kind: 'command', field: 'command', program: 'echo hi', timeoutMs: 30_000 },
        );
        assert.deepEqual(
            { kind: http.kind, url: http.url, allowedEnvVars: http.allowedEnvVars },
            { kind: 'http', url: 'https://hooks.example.com/x', allowedEnvVars: undefined },
        );
        assert.equal(http.headers['X-Source'], 'harness');
        assert.deepEqual(
            { field: exec.field, program: exec.program, args: exec.args, cwd: exec.cwd, timeoutMs: exec.timeoutMs },
            { field: 'exec', program: '/usr/bin/formatter', args: ['--fix'], cwd: 'scripts', timeoutMs: 1500 },
        );
        assert.equal(set.files.length, 1);
    });

    it("takes the command of this platform, and drops a hook written for another platform's alone", () => {
        const set = read({
            version: 1,
            hooks: {
                preToolUse: [
                    { linux: 'echo linux', bash: 'echo bash', command: 'echo command' },
                    { bash: 'echo bash', command: 'echo command' },
                    { powershell: 'Write-Output hi' },
                ],
            },
        });

        assert.deepEqual(
            set.always.map((hook) => hook.program),
            ['echo linux', 'echo bash'],
        );
        assert.equal(set.dropped.length, 1);
        assert.match(set.dropped[0].reason, /no command for this platform/);
    });

    it('drops a malformed hook, reports it, and keeps the hooks next to it', () => {
        const set = read({
            version: 1,
            hooks: {
                preToolUse: [
                    { command: 'echo ok' },
                    { type: 'command' },
                    { type: 'prompt', prompt: 'no' },
                    { type: 'http' },
                    { exec: 'tool', command: 'echo both' },
                    { command: 'echo bad', matcher: '(' },
                    { command: 'echo slow', timeoutSec: -1 },
                    'not even an object',
                ],
                sessionStart: [{ command: 'echo ctx', matcher: '.*' }],
            },
        });

        assert.deepEqual(
            set.always.map((hook) => hook.program),
            ['echo ok'],
        );
        assert.deepEqual(
            set.dropped.map((issue) => [issue.event, issue.reason]),
            [
                ['preToolUse', 'missing "command"'],
                ['preToolUse', 'a prompt hook is only supported on sessionStart'],
                ['preToolUse', 'missing "url", or not an http or https address'],
                ['preToolUse', '"exec" cannot be combined with a command'],
                ['preToolUse', '"matcher" is not a valid regular expression: ('],
                ['preToolUse', 'the timeout is not a positive number of seconds'],
                ['preToolUse', 'the entry is not an object'],
                ['sessionStart', 'event "sessionStart" takes no matcher'],
            ],
        );
        assert.equal(
            set.dropped.every((issue) => issue.file === set.files[0]),
            true,
        );
    });

    it('rejects a whole file that is structurally wrong, and says why', () => {
        const broken = [
            ['{ "version": 1, "hooks": {', /not valid JSON/],
            ['[1, 2]', /holds no JSON object/],
            ['{ "version": 2, "hooks": {} }', /"version" must be 1/],
            ['{ "version": 1, "hooks": { "preToolUse": { "command": "x" } } }', /hooks of "preToolUse" are not a list/],
            ['{ "version": 1, "hooks": { "onToolCall": [] } }', /unknown event "onToolCall"/],
            ['{ "version": 1, "hooks": "none" }', /"hooks" is not an object/],
        ];

        for (const [text, reason] of broken) {
            const set = read(text);
            assert.equal(set.always.length + set.workspace.length, 0, text);
            assert.equal(set.errors.length, 1, text);
            assert.match(set.errors[0].reason, reason);
        }
    });

    it('reads a file as JSON with comments and trailing commas', () => {
        const set = read('{ "version": 1, /* hooks */ "hooks": { "preToolUse": [ { "command": "echo ok", }, ], }, }');
        assert.deepEqual(set.errors, []);
        assert.deepEqual(
            set.always.map((hook) => hook.program),
            ['echo ok'],
        );
    });

    it('lists but does not run the hooks of a file that sets disableAllHooks', () => {
        const set = read({ version: 1, disableAllHooks: true, hooks: { preToolUse: [{ command: 'echo off' }] } });
        assert.equal(set.always.length, 0);
        assert.deepEqual(
            set.disabled.map((entry) => [entry.hook.program, entry.by]),
            [['echo off', set.files[0]]],
        );
    });

    it('keeps the hooks of a workspace file apart from those that always run', () => {
        const set = read({ version: 1, hooks: { preToolUse: [{ command: 'echo repo' }] } }, 'workspace');
        assert.deepEqual([set.always.length, set.workspace.map((hook) => hook.source)], [0, ['workspace']]);
    });

    it('compiles a matcher as a regular expression that has to fit the whole value', () => {
        const {
            always: [{ matcher }],
        } = read({ version: 1, hooks: { postToolUse: [{ command: 'echo x', matcher: 'edit|create' }] } });

        assert.deepEqual(
            ['edit', 'create', 'editor', 'edit_file'].map((value) => matcher.test(value)),
            [true, true, false, false],
        );
    });

    it('accepts legacy identity escapes in ordinary hook matchers', () => {
        const {
            always: [{ matcher }],
        } = read({ version: 1, hooks: { postToolUse: [{ command: 'echo x', matcher: '\\q' }] } });

        assert.equal(matcher.test('q'), true);
    });

    it("leaves a matcher in Claude's format as written: its rules are applied when a tool is matched", () => {
        const readMatcher = (event) => read({ version: 1, hooks: { [event]: [{ command: 'echo x', matcher: '*' }] } });
        const claude = readMatcher('PreToolUse').always[0];
        assert.deepEqual({ text: claude.matcherText, regexp: claude.matcher }, { text: '*', regexp: undefined });
        // Elsewhere a matcher is a regular expression, and `*` alone is not one.
        const plain = readMatcher('preToolUse');
        assert.equal(plain.always.length, 0);
        assert.match(plain.dropped[0].reason, /not a valid regular expression/);
    });

    it('names an event by its runtime name or by an alias, and notes the VS Code spelling', () => {
        assert.deepEqual(hookEventOf('sessionStart'), { event: 'sessionStart', vscodeFormat: false });
        assert.deepEqual(hookEventOf('USERPROMPTSUBMIT'), { event: 'userPromptSubmitted', vscodeFormat: false });
        assert.deepEqual(hookEventOf('UserPromptSubmit'), { event: 'userPromptSubmitted', vscodeFormat: true });
        assert.deepEqual(hookEventOf('Stop'), { event: 'agentStop', vscodeFormat: true });
        assert.deepEqual(hookEventOf('PreToolUse'), { event: 'preToolUse', vscodeFormat: true });
        assert.equal(hookEventOf('agentStop').vscodeFormat, false);
        assert.equal(hookEventOf('SubagentStart').vscodeFormat, false);
        assert.equal(hookEventOf('PreSomething'), undefined);
    });

    it('reads one entry on its own', () => {
        const context = { event: 'preToolUse', vscodeFormat: false, source: 'user', sourceFile: 'f' };
        assert.equal(parseHookEntry({ command: 'echo hi' }, context).hook.program, 'echo hi');
        assert.equal(parseHookEntry({ type: 'shell', command: 'x' }, context).reason, 'unknown type "shell"');
        assert.equal(
            parseHookEntry({ command: 'x', env: { A: 1 } }, context).reason,
            '"env" is not an object of strings',
        );
    });
});

describe('the hooks block of a settings file', () => {
    const file = join(tmpdir(), 'settings.json');

    it('is strict: one bad entry rejects the whole block', () => {
        const good = readInlineHooks(file, { hooks: { preToolUse: [{ command: 'echo ok' }] } }, 'user');
        assert.deepEqual([good.always.length, good.errors], [1, []]);
        const bad = readInlineHooks(
            file,
            { hooks: { preToolUse: [{ command: 'echo ok' }, { type: 'http' }] } },
            'user',
        );

        assert.equal(bad.always.length, 0);
        assert.match(bad.errors[0].reason, /^preToolUse: missing "url"/);
        // A settings file without hooks, or one that is not an object, contributes nothing.
        assert.deepEqual(readInlineHooks(file, { chat: {} }, 'user').files, [file]);
        assert.deepEqual(readInlineHooks(file, 'text', 'user'), emptySet());
    });

    it('notes a top-level disableAllHooks, and files the block under its scope', () => {
        const off = readInlineHooks(
            join(tmpdir(), 'settings.local.json'),
            { disableAllHooks: true, hooks: { sessionEnd: [{ command: 'echo bye' }] } },
            'workspace',
        );

        assert.deepEqual([off.allDisabled, off.workspace.length], [true, 1]);
    });
});

describe('where hooks come from', () => {
    let root;
    let copilotHome;

    beforeEach(() => {
        copilotHome = join(tempDir('htp-test-hookhome-'), '.copilot');
        root = tempDir('htp-test-hookws-');
    });

    const hook = (commandText) => ({ version: 1, hooks: { preToolUse: [{ command: commandText }] } });

    it('finds user and workspace hooks in that order, in files and in settings', () => {
        const dataDir = tempDir('htp-test-profile-');
        write(copilotHome, 'hooks/b.json', hook('echo user-b'));
        write(copilotHome, 'hooks/a.json', hook('echo user-a'));
        write(dataDir, 'hooks/native.json', hook('echo global-native'));
        write(copilotHome, 'settings.json', { hooks: { postToolUse: [{ command: 'echo user-inline' }] } });
        write(root, '.github/hooks/format.json', hook('echo workspace-file'));
        write(root, '.github/hooks/zz.json', hook('echo workspace-file-2'));
        write(root, '.htp/hooks/native.json', hook('echo workspace-native'));
        write(root, '.github/copilot/settings.json', { hooks: { sessionEnd: [{ command: 'echo ws-settings' }] } });
        write(root, '.claude/settings.local.json', { hooks: { sessionStart: [{ command: 'echo ws-claude' }] } });

        const quick = discoverHooks({ copilotHome, dataDir });
        assert.deepEqual(
            quick.always.map((own) => own.program),
            ['echo user-a', 'echo user-b', 'echo global-native', 'echo user-inline'],
        );
        assert.equal(quick.workspace.length, 0);

        const set = discoverHooks({ workspaceRoot: root, copilotHome, dataDir });
        assert.deepEqual(
            set.always.map((own) => own.program),
            ['echo user-a', 'echo user-b', 'echo global-native', 'echo user-inline'],
        );
        assert.deepEqual(
            set.workspace.map((own) => own.program),
            [
                'echo ws-settings',
                'echo ws-claude',
                'echo workspace-file',
                'echo workspace-file-2',
                'echo workspace-native',
            ],
        );
        assert.equal(set.files.length, 9);
        assert.deepEqual(set.dirs, [
            policyHookDir(),
            join(copilotHome, 'hooks'),
            join(dataDir, 'hooks'),
            join(root, '.github', 'hooks'),
            join(root, '.htp', 'hooks'),
        ]);
        assert.deepEqual([set.allDisabled, set.errors, set.dropped], [false, [], []]);
    });

    it('waits for trust before running the hooks of the folder', () => {
        write(copilotHome, 'hooks/user.json', hook('echo user'));
        write(root, '.github/hooks/repo.json', hook('echo repo'));
        const set = discoverHooks({ workspaceRoot: root, copilotHome });
        const names = (hooks) => hooks.map((own) => own.program);

        assert.deepEqual(names(effectiveHooks(set, { trusted: false })), ['echo user']);
        assert.deepEqual(names(effectiveHooks(set, { trusted: true })), ['echo user', 'echo repo']);
        // The hooks an agent declares wait with the folder the agent is defined in.
        const agentHook = command('echo agent', {
            source: 'agent',
            agent: { id: 'a', name: 'a', scope: 'workspace', sourceFile: 'a.md' },
        });

        assert.deepEqual(names(effectiveHooks(set, { trusted: false, agent: [agentHook] })), ['echo user']);
        assert.deepEqual(names(effectiveHooks(set, { trusted: true, agent: [agentHook] })), [
            'echo user',
            'echo repo',
            'echo agent',
        ]);
    });

    it('runs the policy hooks alone once a settings file sets disableAllHooks', () => {
        write(copilotHome, 'hooks/user.json', hook('echo user'));
        write(copilotHome, 'settings.json', { hooks: { sessionEnd: [{ command: 'echo user-inline' }] } });
        write(root, '.github/hooks/repo.json', hook('echo repo'));
        const settings = write(root, '.github/copilot/settings.json', { disableAllHooks: true });
        const set = discoverHooks({ workspaceRoot: root, copilotHome });

        assert.equal(set.allDisabled, true);
        assert.deepEqual(effectiveHooks(set, { trusted: true }), []);
        assert.deepEqual(
            set.disabled.map((entry) => [entry.hook.program, entry.by]),
            [
                ['echo user', settings],
                ['echo user-inline', settings],
                ['echo repo', settings],
            ],
        );
        // A policy hook is the administrator's: a setting of the user's does not reach it.
        const policy = command('echo policy', { source: 'policy' });
        assert.deepEqual(effectiveHooks({ ...set, always: [policy] }, { trusted: true }), [policy]);
    });

    it('reads the hooks a Claude Code settings file groups by matcher', () => {
        write(root, '.claude/settings.json', {
            hooks: {
                PreToolUse: [{ matcher: 'Bash|Edit', hooks: [{ type: 'command', command: 'echo claude' }] }],
                Stop: [{ hooks: [{ type: 'command', command: 'echo stop' }] }],
            },
        });
        const set = discoverHooks({ workspaceRoot: root, copilotHome });
        assert.deepEqual(set.errors, []);
        const [pre, stop] = set.workspace;
        assert.deepEqual(
            { event: pre.event, text: pre.matcherText, regexp: pre.matcher, command: pre.program },
            { event: 'preToolUse', text: 'Bash|Edit', regexp: undefined, command: 'echo claude' },
        );
        assert.deepEqual(
            { event: stop.event, text: stop.matcherText, command: stop.program },
            {
                event: 'agentStop',
                text: undefined,
                command: 'echo stop',
            },
        );
    });

    it('lists hooks with whether they run, and why not', () => {
        write(copilotHome, 'hooks/user.json', hook('echo user'));
        write(root, '.github/hooks/repo.json', hook('echo repo'));
        const off = write(root, '.github/hooks/off.json', { ...hook('echo off'), disableAllHooks: true });
        const set = discoverHooks({ workspaceRoot: root, copilotHome });

        const [repo] = set.workspace;
        assert.deepEqual(
            hookInfos([repo], { trusted: false }).map((info) => [info.enabled, info.error]),
            [[false, HOOKS_WAITING_FOR_TRUST]],
        );
        assert.equal(hookInfos([repo], { trusted: true })[0].enabled, true);
        assert.equal(hookInfos(set.always, { trusted: false })[0].enabled, true);

        const disabledBy = new Map(set.disabled.map((entry) => [entry.hook, entry.by]));
        const [disabled] = hookInfos(
            set.disabled.map((entry) => entry.hook),
            { trusted: true, disabledBy },
        );

        assert.deepEqual(disabled, {
            event: 'preToolUse',
            kind: 'command',
            source: 'workspace',
            sourceFile: off,
            summary: 'echo off',
            enabled: false,
            error: `Disabled by disableAllHooks in ${off}`,
        });
    });

    it('names the policy folder of the platform', () => {
        assert.equal(
            policyHookDir(),
            process.platform === 'win32'
                ? join('C:\\ProgramData', 'GitHub', 'Copilot', 'policy.d')
                : '/etc/github-copilot/policy.d',
        );
    });
});

describe('agent-scoped hooks', () => {
    let dir;
    let roots;

    beforeEach(() => {
        dir = tempDir('htp-test-agenthooks-');
        roots = [{ scope: 'workspace', dir: join(dir, 'agents'), label: 'agents' }];
    });

    const agentFile = (name, frontmatter) =>
        `---\nname: ${name}\ndescription: Formats changed files\n${frontmatter}---\nFormat the files you change.\n`;

    it('reads the hooks of a front matter as an event map, and lists their events on the agent', () => {
        write(
            dir,
            'agents/formatter.agent.md',
            agentFile(
                'formatter',
                'hooks:\n  PostToolUse:\n    - type: command\n      command: ./scripts/format.sh\n      windows: ./scripts/format.ps1\n  Stop:\n    - command: echo done\n',
            ),
        );
        const { agents, agentHooks, hookIssues } = discoverAgentsWithHooks(roots);
        assert.equal(agents[0].error, undefined);
        assert.deepEqual(agents[0].hooks, ['postToolUse', 'agentStop']);
        assert.deepEqual(
            agentHooks
                .get(agents[0].id)
                .map((hook) => [hook.event, hook.program, hook.source, hook.agent.name, hook.agent.scope]),
            [
                ['postToolUse', './scripts/format.sh', 'agent', 'formatter', 'workspace'],
                ['agentStop', 'echo done', 'agent', 'formatter', 'workspace'],
            ],
        );
        assert.deepEqual(hookIssues, []);
        // The list the other readers use is the same.
        assert.deepEqual(discoverAgents(roots), agents);
    });

    it('keeps an agent usable when its hooks are wrong, and reports what is wrong', () => {
        const formatter = write(
            dir,
            'agents/formatter.agent.md',
            agentFile('formatter', 'hooks:\n  PreToolUse:\n    - { command: "echo ok" }\n    - { type: "http" }\n'),
        );

        write(dir, 'agents/linter.agent.md', agentFile('linter', 'hooks:\n  NoEvent: []\n'));
        const { agents, agentHooks, hookIssues } = discoverAgentsWithHooks(roots);
        assert.deepEqual(
            agents.map((agent) => agent.error),
            [undefined, undefined],
        );
        // The hook that is well formed stays, and is the one the agent lists.
        assert.deepEqual(agents[0].hooks, ['preToolUse']);
        assert.equal(agentHooks.get(agents[0].id).length, 1);
        assert.equal(agentHooks.has(agents[1].id), false);
        assert.deepEqual(
            hookIssues.map((issue) => [issue.event ?? 'whole block', issue.reason, issue.file === formatter]),
            [
                ['PreToolUse', 'missing "url", or not an http or https address', true],
                ['whole block', 'unknown event "NoEvent"', false],
            ],
        );
    });

    it('finds nothing to add when a front matter has no hooks', () => {
        const agent = { id: 'a', name: 'a', scope: 'user', sourceFile: 'a.md' };
        assert.deepEqual(parseAgentHooks({}, agent), { hooks: [], issues: [] });
        assert.deepEqual(parseAgentHooks({ hooks: {} }, agent), { hooks: [], issues: [] });
    });

    it('fingerprints inline hook behavior, not unrelated settings or formatting', () => {
        const home = tempDir('htp-test-hookhome-');
        const root = tempDir('htp-test-hookws-');
        const copilotHome = join(home, '.copilot');
        const settings = 'settings.json';
        const snapshot = () => discoverCustomizations({ workspaceRoot: root, copilotHome, home }).fingerprint;
        const before = snapshot();
        write(copilotHome, settings, { allowTemporaryDirectoryAccess: true });
        assert.equal(snapshot(), before, 'an unrelated settings file must not change the hook fingerprint');
        const hooks = { preToolUse: [{ command: 'echo before', matcher: 'bash' }] };
        write(copilotHome, settings, { allowTemporaryDirectoryAccess: true, hooks });
        const enabled = snapshot();
        assert.notEqual(enabled, before, 'adding a real hook must change the fingerprint');
        write(copilotHome, settings, JSON.stringify({ allowTemporaryDirectoryAccess: false, hooks }, null, 4));
        assert.equal(snapshot(), enabled, 'an unrelated rewrite must not invalidate existing hooks');
        write(copilotHome, settings, { hooks: { preToolUse: [{ command: 'echo after', matcher: 'bash' }] } });
        const changed = snapshot();
        assert.notEqual(changed, enabled, 'changing a hook command must change the fingerprint');
        write(copilotHome, settings, { hooks: { preToolUse: [{ command: 'echo after', matcher: 'read' }] } });
        const matcherChanged = snapshot();
        assert.notEqual(matcherChanged, changed, 'changing a matcher must change the fingerprint');
        write(copilotHome, settings, { hooks, disableAllHooks: true });
        assert.notEqual(snapshot(), enabled, 'disabling hooks must change the fingerprint');
        write(copilotHome, settings, { hooks: { notAnEvent: [{ command: 'echo bad' }] } });
        assert.notEqual(snapshot(), before, 'invalid hook diagnostics must change the fingerprint');
        write(copilotHome, settings, { allowTemporaryDirectoryAccess: true });
        assert.equal(snapshot(), before, 'removing hooks and diagnostics returns to the original fingerprint');
    });

    it('ignores raw hook field order but retains effective disablement, hook order and argument order', () => {
        const home = tempDir('htp-test-hookhome-');
        const root = tempDir('htp-test-hookws-');
        const copilotHome = join(home, '.copilot');
        const settings = 'settings.json';
        const snapshot = (disabled = new Set()) =>
            discoverCustomizations({ workspaceRoot: root, copilotHome, home, disabled });
        const writeHooks = (preToolUse) => write(copilotHome, settings, { hooks: { preToolUse } });
        const first = { command: 'echo before', matcher: 'bash' };
        const second = { exec: 'echo', args: ['first', 'second'], matcher: 'bash' };
        writeHooks([first, second]);
        const before = snapshot();
        const [oldHook] = before.hooks.always;
        const oldDisabled = snapshot(new Set([oldHook.toggleId]));
        assert.equal(oldDisabled.hooks.always[0].disabledByUser, true);
        assert.notEqual(oldDisabled.fingerprint, before.fingerprint);

        writeHooks([{ matcher: 'bash', command: 'echo before' }, second]);
        const reordered = snapshot();
        assert.equal(reordered.fingerprint, before.fingerprint, 'reordering entry fields is not a behavior change');
        const [newHook] = reordered.hooks.always;
        assert.notEqual(newHook.toggleId, oldHook.toggleId, 'legacy persisted hook IDs remain unchanged in format');
        assert.equal(
            snapshot(new Set([newHook.toggleId])).fingerprint,
            oldDisabled.fingerprint,
            'equivalent effective disablement has the same fingerprint despite different legacy IDs',
        );

        // No migration of persisted IDs is attempted: if an old ID does not
        // match the edited file, the effective enablement change is detected.
        const noLongerDisabled = snapshot(new Set([oldHook.toggleId]));
        assert.equal(noLongerDisabled.hooks.always[0].disabledByUser, false);
        assert.notEqual(noLongerDisabled.fingerprint, oldDisabled.fingerprint);

        writeHooks([second, first]);
        assert.notEqual(snapshot().fingerprint, before.fingerprint, 'execution order is significant');
        writeHooks([first, { ...second, args: ['second', 'first'] }]);
        assert.notEqual(snapshot().fingerprint, before.fingerprint, 'argument order is significant');
    });

    it('ignores distinct HTTP header ordering but retains alias and command environment ordering', () => {
        const home = tempDir('htp-test-hookhome-');
        const root = tempDir('htp-test-hookws-');
        const copilotHome = join(home, '.copilot');
        const snapshot = (entry) => {
            write(copilotHome, 'settings.json', { hooks: { preToolUse: [entry] } });

            return discoverCustomizations({ workspaceRoot: root, copilotHome, home });
        };
        const http = { type: 'http', url: 'https://hooks.example.com/x' };
        const original = snapshot({ ...http, headers: { 'X-Trace': 'a', 'X-Project': 'b' } });
        const reordered = snapshot({ ...http, headers: { 'X-Project': 'b', 'X-Trace': 'a' } });

        assert.deepEqual(
            [...new globalThis.Headers(original.hooks.always[0].headers)],
            [...new globalThis.Headers(reordered.hooks.always[0].headers)],
        );
        assert.equal(reordered.fingerprint, original.fingerprint, 'distinct header order is immaterial');

        const aliases = snapshot({ ...http, headers: { 'X-Trace': 'a', 'X-Project': 'b', 'x-trace': 'c' } });
        const moved = snapshot({ ...http, headers: { 'X-Project': 'b', 'X-Trace': 'a', 'x-trace': 'c' } });
        const reversed = snapshot({ ...http, headers: { 'X-Project': 'b', 'x-trace': 'c', 'X-Trace': 'a' } });
        assert.equal(new globalThis.Headers(aliases.hooks.always[0].headers).get('x-trace'), 'a, c');
        assert.equal(new globalThis.Headers(reversed.hooks.always[0].headers).get('x-trace'), 'c, a');
        assert.equal(moved.fingerprint, aliases.fingerprint, 'moving unrelated headers preserves alias order');
        assert.notEqual(reversed.fingerprint, aliases.fingerprint, 'same-name header order affects the request');

        // A spawned POSIX executable can read environment entries in insertion
        // order; Windows also merges differently cased environment keys in order.
        const command = { command: 'env' };
        const env = snapshot({ ...command, env: { TRACE: 'a', PROJECT: 'b' } });
        const envReordered = snapshot({ ...command, env: { PROJECT: 'b', TRACE: 'a' } });
        assert.notEqual(envReordered.fingerprint, env.fingerprint);
    });

    it('is part of what a workspace snapshot reads, as are the hook files', () => {
        const home = tempDir('htp-test-hookhome-');
        const root = tempDir('htp-test-hookws-');
        const copilotHome = join(home, '.copilot');
        write(
            root,
            '.github/agents/formatter.agent.md',
            agentFile('formatter', 'hooks:\n  agentStop:\n    - command: echo reviewed\n'),
        );
        write(copilotHome, 'hooks/user.json', { version: 1, hooks: { sessionEnd: [{ command: 'echo bye' }] } });

        const snapshot = discoverCustomizations({ workspaceRoot: root, copilotHome, home });
        assert.deepEqual(
            snapshot.hooks.always.map((hook) => hook.program),
            ['echo bye'],
        );
        assert.deepEqual([...snapshot.agentHooks.keys()], [snapshot.agents[0].id]);
        assert.deepEqual(snapshot.hooks.errors, []);
        // A hook file added later is a change the workspace picks up on its next refresh.
        write(root, '.github/hooks/new.json', { version: 1, hooks: { preToolUse: [{ command: 'echo new' }] } });
        const next = discoverCustomizations({ workspaceRoot: root, copilotHome, home });
        assert.notEqual(next.fingerprint, snapshot.fingerprint);
    });
});

describe('tool names for hooks', () => {
    it("gives tools Copilot's name, and leaves the name of the tools it has none for", () => {
        const expected = {
            edit_file: 'edit',
            apply_patch: 'edit',
            write_file: 'create',
            execute_command: process.platform === 'win32' ? 'powershell' : 'bash',
            search_content: 'grep',
            find_files: 'glob',
            subagent: 'task',
            task_write: 'update_todo',
            lsp_diagnostics: 'lsp_diagnostics',
            github_search: 'github_search',
        };

        for (const [tool, name] of Object.entries(expected)) {
            assert.equal(copilotToolName(tool), name, tool);
        }
    });

    it("gives tools Claude Code's name, for the hooks written in its format", () => {
        const expected = {
            execute_command: 'Bash',
            view: 'Read',
            write_file: 'Write',
            edit_file: 'Edit',
            ask_user: 'AskUserQuestion',
            task_update: 'TodoWrite',
            subagent: 'Agent',
            file_info: 'file_info',
        };

        for (const [tool, name] of Object.entries(expected)) {
            assert.equal(claudeToolName(tool), name, tool);
        }
    });

    const withMatcher = (event, text, vscodeFormat) =>
        command('echo x', { event, matcher: tryRegExp(text), matcherText: text, vscodeFormat });

    it('tests a matcher against the Copilot name and against the name of the harness', () => {
        const copilot = withMatcher('preToolUse', 'edit|create', false);
        assert.deepEqual(
            ['edit_file', 'write_file', 'view', 'ast_edit'].map((tool) => toolMatches(copilot, tool)),
            [true, true, false, true],
        );
        const native = withMatcher('postToolUse', 'edit_file|ast_edit', false);
        assert.deepEqual(
            ['edit_file', 'ast_edit', 'apply_patch'].map((tool) => toolMatches(native, tool)),
            [true, true, false],
        );
        assert.equal(toolMatches(command('echo x'), 'anything'), true);
    });

    it('follows the matcher rules of Claude Code for the hooks written the VS Code way', () => {
        const claude = (text) => withMatcher('preToolUse', text, true);
        assert.equal(toolMatches(claude('*'), 'execute_command'), true);
        assert.equal(toolMatches(claude('**'), 'view'), true);
        assert.equal(toolMatches(claude(''), 'edit_file'), true);
        assert.deepEqual(
            ['edit_file', 'apply_patch', 'view'].map((tool) => toolMatches(claude('Bash|Edit'), tool)),
            [true, true, false],
        );
        assert.equal(toolMatches(claude('Task'), 'subagent'), true);
        assert.equal(toolMatches(claude('\\q'), 'q'), true);
        assert.deepEqual(
            ['write_file', 'edit_file'].map((tool) => toolMatches(claude('Read|Write.*'), tool)),
            [true, false],
        );
        // A pattern that is no regular expression matches nothing.
        assert.equal(toolMatches(claude('Read|('), 'view'), false);
        // A PascalCase event other than these two keeps the plain regular expression rule.
        assert.equal(toolMatches(withMatcher('postToolUse', 'Edit', true), 'edit_file'), false);
    });
});
