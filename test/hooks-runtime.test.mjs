// Unit tests of running Copilot hooks: what a command or HTTP hook receives and answers, and the rules the runtime
// follows for a tool call, a subagent, a turn and a session. They import the built runtime. The command hook they
// configure is `helpers/hook.cjs`: it logs the input it reads and answers as it is told.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RequestContext } from '@mastra/core/request-context';
import {
    STOP_HOOK_LIMIT,
    SUBAGENT_KEY,
    HookRuntime,
    HookSessions,
    resultText,
    scopeOf,
} from '../dist/runtime/hook-events.js';
import { transcriptLines } from '../dist/runtime/hook-transcript.js';
import {
    ALLOW_LOCALHOST,
    hookInput,
    httpHookAddress,
    httpHookHeaders,
    parseHookOutput,
    runHook,
} from '../dist/runtime/hooks.js';

const HOOK = fileURLToPath(new URL('./helpers/hook.mjs', import.meta.url));

/** Marks tools that never ask for approval. Mastra keeps the mark non-enumerable. */
const APPROVAL_EXEMPT = Symbol.for('mastra.tool.approvalExempt');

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

    delete process.env[ALLOW_LOCALHOST];
    delete process.env.HTP_HOOK_TEST_HOME;
});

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

/** What the hooks logged, as the JSON objects they read; nothing yet when there is no log. */
const readLog = (log) => {
    try {
        return readFileSync(log, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line));
    } catch {
        return [];
    }
};

/** Polls until `read` says so. Hooks that are not waited for finish a moment after they were started. */
async function until(read, label) {
    for (const start = performance.now(); ; await new Promise((resolve) => setTimeout(resolve, 20))) {
        if (read()) {
            return;
        }

        if (performance.now() - start > 5000) {
            throw new Error(`Timed out waiting for ${label}`);
        }
    }
}

describe('what a command hook receives and answers', () => {
    let dir;
    let log;
    /** A hook that runs the helper with an answer: the JSON it prints, or the behaviour a word names. */
    let hook;

    beforeEach(() => {
        dir = tempDir('htp-test-hookrun-');
        log = join(dir, 'hook.log');
        hook = (answer, extra = {}) => command(`node ${HOOK} ${log} '${answer}'`, extra);
    });

    it('sends the input as JSON on stdin and reads the JSON object the hook prints', async () => {
        const input = { sessionId: 's1', timestamp: 1, cwd: '/w', toolName: 'edit', toolArgs: { path: 'a.ts' } };
        const run = await runHook(hook('{"permissionDecision":"allow","permissionDecisionReason":"fine"}'), input, {
            root: dir,
        });

        assert.equal(run.status, 'ok');
        assert.deepEqual(run.output, { permissionDecision: 'allow', permissionDecisionReason: 'fine' });
        assert.deepEqual(readLog(log), [input]);
    });

    it('runs the hook where it says, with the environment it names', async () => {
        process.env.HTP_HOOK_TEST_HOME = dir;
        mkdirSync(join(dir, 'sub'));
        const named = await runHook(
            command(`node ${HOOK} ${log} env`, {
                env: { HOME: 'from-hook', WHERE: '${HTP_HOOK_TEST_HOME}/hooks' },
                cwd: 'sub',
            }),
            {},
            { root: dir },
        );

        assert.deepEqual(named.output, { cwd: join(dir, 'sub'), home: 'from-hook', where: `${dir}/hooks` });
        const byDefault = await runHook(command(`node ${HOOK} ${log} env`), {}, { root: dir });
        assert.deepEqual(
            { cwd: byDefault.output.cwd, home: byDefault.output.home },
            { cwd: dir, home: process.env.HOME },
        );
    });

    it('tells the exit codes apart and keeps what the hook wrote', async () => {
        const ok = await runHook(hook('{"decision":"block","reason":"again"}'), {}, { root: dir });
        assert.deepEqual([ok.status, ok.output], ['ok', { decision: 'block', reason: 'again' }]);

        const refused = await runHook(hook('exit2'), {}, { root: dir });
        assert.deepEqual([refused.status, refused.stderr], ['exit-2', 'refused by policy']);

        const broken = await runHook(hook('crash'), {}, { root: dir });
        assert.deepEqual([broken.status, broken.stderr], ['failed', 'the hook broke']);
        assert.match(broken.message, /^Hook command exited with code 1: node /);

        // For a failure hook, the output of a command that exits with 2 is the guidance it gives.
        const guidance = await runHook(hook('stdout2', { event: 'postToolUseFailure' }), {}, { root: dir });
        assert.deepEqual([guidance.status, guidance.stdout], ['exit-2', 'use a tabs file']);
    });

    it('names the command that failed, cut to 80 characters', async () => {
        const run = await runHook(
            hook('crash', { program: `node ${HOOK} ${log} crash ${'x'.repeat(200)}` }),
            {},
            {
                root: dir,
            },
        );

        assert.equal(run.message.endsWith('…'), true);
        assert.ok(run.message.length < 160, run.message);
    });

    it('runs an executable without a shell, as given by exec and args', async () => {
        // In a shell the argument below would be taken apart; as an argument it arrives as written.
        const answer = '{"$HOME;|`echo no`":"kept as written"}';
        const run = await runHook(
            command('unused', { field: 'exec', program: process.execPath, args: [HOOK, log, answer] }),
            {},
            { root: dir },
        );

        assert.equal(run.status, 'ok');
        assert.deepEqual(run.output, { '$HOME;|`echo no`': 'kept as written' });
    });

    it('kills a hook that runs past its timeout, and what it started', async () => {
        const run = await runHook(hook('sleep', { timeoutMs: 800 }), {}, { root: dir });
        assert.equal(run.status, 'timeout');
        assert.match(run.message, /timed out after 1 seconds/);
        const pid = Number(readFileSync(`${log}.pid`, 'utf8'));
        assert.throws(() => process.kill(pid, 0), /ESRCH/);
    });

    it('stops waiting for a hook when the run it belongs to is stopped', async () => {
        const stop = new AbortController();
        const running = runHook(hook('sleep'), {}, { root: dir, signal: stop.signal });
        await until(() => readLog(log).length === 1, 'the hook to start');
        stop.abort();
        assert.equal((await running).status, 'aborted');
    });

    it('reads progress messages on their way, and no output from anything that is not one JSON object', () => {
        const parsed = (text) => {
            const { output, progress } = parseHookOutput(text);

            return { output, progress };
        };

        assert.deepEqual(parsed('{"type":"progress","message":"Checking"}\n{"permissionDecision":"deny"}'), {
            output: { permissionDecision: 'deny' },
            progress: ['Checking'],
        });
        assert.deepEqual(parsed('{"type":"progress","message":"One","temporary":true}\n\n  {"x":1}\n'), {
            output: { x: 1 },
            progress: ['One'],
        });
        const nothing = { output: undefined, progress: [] };
        assert.deepEqual(parsed(''), nothing);
        assert.deepEqual(parsed('all good'), nothing);
        assert.deepEqual(parsed('{"a":1}\n{"b":2}'), nothing);
        assert.deepEqual(parsed('[1,2]'), nothing);
        assert.deepEqual(parsed('{"type":"progress"}\n{"a":1}'), { output: { a: 1 }, progress: [''] });
        // A progress object spread over lines is not recognized as one, and so keeps the output from parsing.
        assert.deepEqual(parsed('{\n "type": "progress",\n "message": "x"\n}\n{"a":1}'), nothing);
    });

    it('builds the VS Code payload for an event written the VS Code way', () => {
        const common = { sessionId: 's1', cwd: '/w' };
        const fields = {
            toolName: 'bash',
            toolArgs: { path: 'a' },
            toolResult: { resultType: 'success', textResultForLlm: 'ok' },
        };
        const camel = hookInput(command('x'), common, fields);
        assert.deepEqual(Object.keys(camel), ['sessionId', 'timestamp', 'cwd', 'toolName', 'toolArgs', 'toolResult']);
        assert.equal(typeof camel.timestamp, 'number');

        const started = Date.now();
        const vscode = hookInput(command('x', { event: 'postToolUse', vscodeFormat: true }), common, fields);
        const { timestamp, ...rest } = vscode;
        assert.deepEqual(rest, {
            hook_event_name: 'PostToolUse',
            session_id: 's1',
            cwd: '/w',
            tool_name: 'bash',
            tool_input: { path: 'a' },
            tool_result: { result_type: 'success', text_result_for_llm: 'ok' },
        });
        assert.ok(Math.abs(Date.parse(timestamp) - started) < 5000);
        assert.equal(
            hookInput(command('x', { event: 'agentStop', vscodeFormat: true }), common, {}).hook_event_name,
            'Stop',
        );
        assert.equal(
            hookInput(command('x', { event: 'subagentStop', vscodeFormat: true }), common, { response: 'done' })
                .last_assistant_message,
            'done',
        );
        assert.equal(
            hookInput(command('x', { event: 'errorOccurred', vscodeFormat: true }), common, {
                error: { message: 'x', name: 'Error', stack: 's' },
                errorContext: 'tool_execution',
                recoverable: true,
            }).error_context,
            'tool_execution',
        );
    });

    it('names the notification event the same way in both payload formats', () => {
        const common = { sessionId: 's1', cwd: '/w' };
        const fields = { message: 'Permission needed', notification_type: 'permission_prompt' };
        const camel = hookInput(command('x', { event: 'notification' }), common, fields);
        assert.deepEqual(Object.keys(camel), [
            'sessionId',
            'timestamp',
            'cwd',
            'hook_event_name',
            'message',
            'notification_type',
        ]);
        const vscode = hookInput(command('x', { event: 'notification', vscodeFormat: true }), common, fields);
        assert.deepEqual(Object.keys(vscode), [
            'hook_event_name',
            'session_id',
            'timestamp',
            'cwd',
            'message',
            'notification_type',
        ]);
        assert.equal(vscode.hook_event_name, 'Notification');
    });

    it('gives the text a tool result holds, whichever shape the tool used', () => {
        assert.equal(resultText('plain'), 'plain');
        assert.equal(resultText({ content: 'a' }), 'a');
        assert.equal(
            resultText({
                content: [
                    { type: 'text', text: 'a' },
                    { type: 'text', text: 'b' },
                ],
            }),
            'a\nb',
        );
        assert.equal(resultText({ text: 'a', other: 1 }), 'a');
        assert.equal(resultText({ path: 'a.ts', bytes: 3 }), '{\n  "path": "a.ts",\n  "bytes": 3\n}');
        assert.equal(resultText(undefined), '');
    });
});

describe('HTTP hooks', () => {
    let dir;
    let server;
    let base;
    let received;

    beforeEach(async () => {
        dir = tempDir('htp-test-hookhttp-');
        received = [];
        server = createServer((request, response) => {
            let body = '';
            request.on('data', (chunk) => (body += chunk));
            request.on('end', () => {
                received.push({
                    url: request.url,
                    headers: request.headers,
                    body: body ? JSON.parse(body) : undefined,
                });

                if (request.url === '/fail') {
                    response.writeHead(500).end('no');
                } else if (request.url === '/hang') {
                    // Never answered: the client has to give up on its own.
                } else {
                    response
                        .writeHead(200, { 'Content-Type': 'application/json' })
                        .end('{"additionalContext":"from the server"}');
                }
            });
        });
        await new Promise((resolve) => {
            server.listen(0, '127.0.0.1', resolve);
        });
        base = `http://127.0.0.1:${server.address().port}`;
    });

    afterEach(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => {
            server.close(resolve);
        });
    });

    const http = (event, url, extra = {}) => command('x', { event, kind: 'http', url, ...extra });
    /** An address the hooks refuse, put together here: one written out is something a linter is right to flag. */
    const refused = (scheme, rest) => `${scheme}://${rest}`;

    it('posts the input as JSON and reads the JSON object of the answer', async () => {
        process.env[ALLOW_LOCALHOST] = '1';
        const run = await runHook(
            http('postToolUse', `${base}/hook`, { headers: { 'X-Source': 'harness' } }),
            { toolName: 'edit' },
            { root: dir },
        );

        assert.equal(run.status, 'ok');
        assert.deepEqual(run.output, { additionalContext: 'from the server' });
        assert.equal(received.length, 1);
        assert.deepEqual(
            {
                url: received[0].url,
                type: received[0].headers['content-type'],
                source: received[0].headers['x-source'],
                body: received[0].body,
            },
            { url: '/hook', type: 'application/json', source: 'harness', body: { toolName: 'edit' } },
        );
    });

    it('allows plain http on this machine only when asked, and never where permissions are granted', () => {
        const address = (hook, env = {}) => httpHookAddress(hook, env);
        const url = `${base}/x`;
        assert.match(address(http('postToolUse', url)).reason, new RegExp(ALLOW_LOCALHOST));
        assert.equal(address(http('postToolUse', url), { [ALLOW_LOCALHOST]: '1' }).url, `${base}/x`);
        assert.equal(
            address(http('postToolUse', 'http://localhost/x'), { [ALLOW_LOCALHOST]: '1' }).url,
            'http://localhost/x',
        );
        assert.equal(
            address(http('postToolUse', 'http://[::1]:4000/x'), { [ALLOW_LOCALHOST]: '1' }).url,
            'http://[::1]:4000/x',
        );
        assert.match(
            address(http('postToolUse', 'http://example.com/x'), { [ALLOW_LOCALHOST]: '1' }).reason,
            /only https/,
        );
        assert.match(address(http('preToolUse', url), { [ALLOW_LOCALHOST]: '1' }).reason, /must use https/);
        assert.match(address(http('permissionRequest', url), { [ALLOW_LOCALHOST]: '1' }).reason, /must use https/);
        assert.match(
            address(http('postToolUse', url, { allowedEnvVars: ['TOKEN'] }), { [ALLOW_LOCALHOST]: '1' }).reason,
            /must use https/,
        );
        assert.equal(
            address(http('preToolUse', 'https://example.com/x', { allowedEnvVars: ['TOKEN'] })).url,
            'https://example.com/x',
        );
        assert.match(address(http('postToolUse', refused('ftp', 'x'))).reason, /not an http or https address/);
        assert.match(address(http('postToolUse', 'not a url')).reason, /not a valid address/);
    });

    it('expands in the headers only the environment variables the hook allows', () => {
        process.env.HTP_HOOK_TEST_HOME = '/home/of/the/user';
        const hook = http('postToolUse', 'https://hooks.example.com/x', {
            headers: {
                'X-Home': '${HTP_HOOK_TEST_HOME}',
                'X-Path': '${PATH}',
                'X-Both': '${HTP_HOOK_TEST_HOME} at ${PATH}',
                'X-Default': '${HTP_HOOK_TEST_HOME:-none}',
            },
            allowedEnvVars: ['HTP_HOOK_TEST_HOME'],
        });

        assert.deepEqual(httpHookHeaders(hook, process.env), {
            'X-Home': '/home/of/the/user',
            'X-Path': '${PATH}',
            'X-Both': '/home/of/the/user at ${PATH}',
            'X-Default': '${HTP_HOOK_TEST_HOME:-none}',
        });
        // Without the list nothing is expanded: a header is where a secret would leave the machine.
        assert.equal(
            httpHookHeaders({ ...hook, allowedEnvVars: undefined }, process.env)['X-Home'],
            '${HTP_HOOK_TEST_HOME}',
        );
    });

    it('counts a request that fails, is refused or times out as no answer', async () => {
        process.env[ALLOW_LOCALHOST] = '1';
        const failed = await runHook(http('postToolUse', `${base}/fail`), {}, { root: dir });
        assert.deepEqual([failed.status, failed.output], ['unreachable', undefined]);
        assert.match(failed.message, /answered 500/);

        const refusedRun = await runHook(http('postToolUse', refused('http', 'example.invalid/x')), {}, { root: dir });
        assert.deepEqual([refusedRun.status, refusedRun.output], ['refused', undefined]);
        assert.match(refusedRun.message, /only https/);

        const slow = await runHook(http('postToolUse', `${base}/hang`, { timeoutMs: 600 }), {}, { root: dir });
        assert.deepEqual([slow.status, slow.output], ['timeout', undefined]);
        assert.equal(received.at(-1).url, '/hang');
    });
});

/** A hook runtime with what it needs from outside, and a record of what it asked for. */
function harness({
    hooks = [],
    agentHooks = [],
    agents = [],
    verdict = 'ask',
    transcript,
    categoryOf = () => null,
} = {}) {
    const calls = { approvals: [], aborts: [], sent: [] };
    // The folder of the session has to exist: a hook runs in it.
    const root = tempDir('htp-test-hookws-');
    const runtime = new HookRuntime({
        set: {
            always: hooks,
            workspace: [],
            disabled: [],
            allDisabled: false,
            errors: [],
            dropped: [],
            files: [],
            dirs: [],
        },
        agentHooks: new Map(agentHooks),
        agents: new Map(agents),
        root,
        trusted: true,
        categoryOf,
        sessions: new HookSessions(),
        log: {
            debug() {},
            info() {},
            warn() {},
            error() {},
            child() {
                return this;
            },
        },
        approvalOf: async (sessionId, toolName) => {
            calls.approvals.push([sessionId, toolName]);

            return verdict;
        },
        abort: (sessionId) => calls.aborts.push(sessionId),
        send: async (sessionId, content) => {
            calls.sent.push([sessionId, content]);
        },
        transcriptPath: async () => transcript,
    });

    return { runtime, calls, root };
}

/** A runtime whose hooks run the helper command. Each hook is an event and the answer it gives. */
function runtimeWith(hooks, options) {
    const log = join(tempDir('htp-test-hookrules-'), 'hook.log');
    const made = hooks.map(({ event, answer, ...extra }) =>
        command(`node ${HOOK} ${log} '${answer}'`, { event, timeoutMs: 4000, ...extra }),
    );

    return { ...harness({ ...options, hooks: made }), log };
}

/** The request context of a run: its session, and the subagent it runs for when it is one. */
function runContext({ sessionId = 'session-1', modeId = 'build', subagent, signal } = {}) {
    const context = new RequestContext();
    context.set('controller', { sessionId, session: { modeId }, abortSignal: signal });

    if (subagent) {
        context.set(SUBAGENT_KEY, subagent);
    }

    return context;
}

/** The request context as an approval check receives it: a plain copy. */
const plain = (context) => Object.fromEntries(context.entries());

/** A tool, as a step hands it over. It answers `result`, or what `result` computes from its arguments. */
const echoTool = (result = 'done') => ({
    requireApproval: false,
    execute: async (args) => (typeof result === 'function' ? result(args) : result),
});

/** Wraps tools for a run, as the agent loop has a processor do, and returns them by name. */
const wrap = (runtime, tools, context = runContext()) => runtime.wrapStepTools(tools, context);

const AGENT = {
    id: 'agent:reviewer',
    name: 'reviewer',
    description: 'Reviews code',
    scope: 'user',
    sourceFile: 'reviewer.agent.md',
};
const SUBAGENT = { ...AGENT, type: AGENT.id };
const subagentContext = () => ({ requestContext: runContext({ subagent: SUBAGENT }) });

describe('the hooks of a tool call', () => {
    const rules = (hooks, options) => runtimeWith(hooks, options);

    it('leaves every tool alone when there is no hook', () => {
        const { runtime } = harness();
        assert.equal(runtime.empty, true);
        assert.equal(wrap(runtime, { view: echoTool() }), undefined);
        assert.equal(runtime.plan('view'), undefined);
        assert.equal(runtime.has('preToolUse'), false);
        assert.deepEqual(runtime.workspaceToolConfig(), {});
    });

    it('denies a call a preToolUse hook refuses, without asking the user', async () => {
        const { runtime, calls, log, root } = rules([
            { event: 'preToolUse', answer: '{"permissionDecision":"deny","permissionDecisionReason":"locked file"}' },
        ]);
        const context = runContext();
        const tool = wrap(runtime, { edit_file: echoTool() }, context).edit_file;
        assert.equal(await tool.needsApprovalFn({ path: 'a.ts' }, { requestContext: plain(context) }), false);
        await assert.rejects(
            tool.execute({ path: 'a.ts' }, { requestContext: context }),
            /Denied by preToolUse hook: locked file/,
        );
        assert.deepEqual(calls.approvals, []);
        assert.deepEqual(
            readLog(log).map((line) => [line.toolName, line.toolArgs, line.cwd, line.hook_event_name]),
            [['edit', { path: 'a.ts' }, root, undefined]],
        );
    });

    it('runs a call a preToolUse hook allows, where the user would have been asked', async () => {
        const { runtime, calls } = rules([{ event: 'preToolUse', answer: '{"permissionDecision":"allow"}' }]);
        const context = runContext();
        const tool = wrap(runtime, { edit_file: echoTool() }, context).edit_file;
        assert.equal(await tool.needsApprovalFn({}, { requestContext: plain(context) }), false);
        assert.equal(await tool.execute({}, { requestContext: context }), 'done');
        assert.deepEqual(calls.approvals, []);
    });

    it('asks the user when no hook decides, and runs the hooks once only, also across an approval', async () => {
        const { runtime, calls, log } = rules([
            { event: 'preToolUse', answer: '{"permissionDecision":"ask"}' },
            { event: 'preToolUse', answer: '{}' },
        ]);
        const context = runContext();
        const tool = wrap(runtime, { edit_file: echoTool() }, context).edit_file;
        // The approval check runs before the call suspends, and once more when it resumes.
        assert.equal(await tool.needsApprovalFn({}, { requestContext: plain(context) }), true);
        assert.equal(await tool.needsApprovalFn({}, { requestContext: plain(context) }), true);
        assert.equal(await tool.execute({}, { requestContext: context }), 'done');
        assert.deepEqual(calls.approvals, [['session-1', 'edit_file']]);
        assert.equal(readLog(log).length, 2);
    });

    it('lets a hook substitute the arguments of the call, and gives the next hook those', async () => {
        const { runtime, log } = rules([
            { event: 'preToolUse', answer: '{"modifiedArgs":{"path":"renamed.ts"}}' },
            { event: 'postToolUse', answer: '{}' },
        ]);
        const context = runContext();
        const tool = wrap(runtime, { write_file: echoTool((args) => args.path) }, context).write_file;
        assert.equal(await tool.needsApprovalFn({ path: 'a.ts' }, { requestContext: plain(context) }), true);
        assert.equal(await tool.execute({ path: 'a.ts' }, { requestContext: context }), 'renamed.ts');
        assert.deepEqual(
            readLog(log).map((line) => [line.toolName, line.toolArgs]),
            [
                ['create', { path: 'a.ts' }],
                ['create', { path: 'renamed.ts' }],
            ],
        );
    });

    it('lets a permissionRequest hook answer for the user', async () => {
        const allowed = rules([{ event: 'permissionRequest', answer: '{"behavior":"allow"}' }]);
        const a = wrap(allowed.runtime, { edit_file: echoTool() }).edit_file;
        assert.equal(await a.needsApprovalFn({}, { requestContext: plain(runContext()) }), false);
        assert.equal(await a.execute({}, { requestContext: runContext() }), 'done');
        assert.deepEqual(allowed.calls.approvals, []);

        const denied = rules([{ event: 'permissionRequest', answer: '{"behavior":"deny","message":"not in CI"}' }]);
        const d = wrap(denied.runtime, { edit_file: echoTool() }).edit_file;
        assert.equal(await d.needsApprovalFn({}, { requestContext: plain(runContext()) }), false);
        await assert.rejects(
            d.execute({}, { requestContext: runContext() }),
            /Denied by permissionRequest hook: not in CI/,
        );
        assert.deepEqual(denied.calls.aborts, []);

        // Every hook runs, and a later answer replaces an earlier one.
        const overridden = rules([
            { event: 'permissionRequest', answer: '{"behavior":"allow"}' },
            { event: 'permissionRequest', answer: '{"behavior":"deny"}' },
        ]);
        const o = wrap(overridden.runtime, { edit_file: echoTool() }).edit_file;
        assert.equal(await o.needsApprovalFn({}, { requestContext: plain(runContext()) }), false);
        await assert.rejects(
            o.execute({}, { requestContext: runContext() }),
            /Denied by permissionRequest hook: no reason given/,
        );
    });

    it('does not let a hook grant a request to leave the sandbox', async () => {
        const { runtime } = rules([{ event: 'permissionRequest', answer: '{"behavior":"allow"}' }], { verdict: 'ask' });
        const context = runContext();
        const tool = wrap(runtime, { execute_command: echoTool() }, context).execute_command;
        assert.equal(await tool.needsApprovalFn({ command: 'x' }, { requestContext: plain(context) }), false);
        assert.equal(
            await tool.needsApprovalFn(
                { command: 'x', requestSandboxBypass: true },
                { requestContext: plain(context) },
            ),
            true,
        );
    });

    it('stops the session when a permissionRequest hook denies with interrupt', async () => {
        const { runtime, calls } = rules([
            { event: 'permissionRequest', answer: '{"behavior":"deny","interrupt":true}' },
        ]);
        const tool = wrap(runtime, { edit_file: echoTool() }).edit_file;
        await assert.rejects(tool.execute({}, { requestContext: runContext() }), /Denied by permissionRequest hook/);
        assert.deepEqual(calls.aborts, ['session-1']);
    });

    it('fails closed on a crashed command hook and on exit code 2, and open on a timeout', async () => {
        const crashed = rules([{ event: 'preToolUse', answer: 'crash' }]);
        const c = wrap(crashed.runtime, { edit_file: echoTool() }).edit_file;
        assert.equal(await c.needsApprovalFn({}, { requestContext: plain(runContext()) }), false);
        await assert.rejects(
            c.execute({}, { requestContext: runContext() }),
            /Denied by preToolUse hook \(hook errored\)/,
        );

        // Exit code 2 denies even where the output claims to allow the call.
        const exit2 = rules([{ event: 'preToolUse', answer: 'exit2' }]);
        const e = wrap(exit2.runtime, { edit_file: echoTool() }).edit_file;
        assert.equal(await e.needsApprovalFn({}, { requestContext: plain(runContext()) }), false);
        await assert.rejects(
            e.execute({}, { requestContext: runContext() }),
            /Denied by preToolUse hook: refused by policy/,
        );

        const slow = rules([{ event: 'preToolUse', answer: 'sleep', timeoutMs: 600 }]);
        const s = wrap(slow.runtime, { edit_file: echoTool() }).edit_file;
        assert.equal(await s.needsApprovalFn({}, { requestContext: plain(runContext()) }), true);
        assert.equal(await s.execute({}, { requestContext: runContext() }), 'done');
    });

    it('appends the context of postToolUse hooks to the result, and lets one replace the result', async () => {
        const { runtime, log } = rules([
            { event: 'postToolUse', answer: '{"additionalContext":"run the tests"}' },
            {
                event: 'postToolUse',
                answer: '{"modifiedResult":{"resultType":"success","textResultForLlm":"rewritten"}}',
            },
            { event: 'postToolUse', answer: '{"additionalContext":"then the linter"}' },
        ]);
        const context = runContext();
        const tool = wrap(runtime, { edit_file: echoTool('original output') }, context).edit_file;
        assert.equal(tool.needsApprovalFn, undefined);
        assert.equal(
            await tool.execute({}, { requestContext: context }),
            'rewritten\n\nrun the tests\n\nthen the linter',
        );
        // Each hook is told what the model has so far.
        assert.deepEqual(
            readLog(log).map((line) => line.toolResult.textResultForLlm),
            ['original output', 'original output', 'rewritten'],
        );
    });

    it('keeps the result as it was when the hooks add nothing', async () => {
        const { runtime } = rules([
            { event: 'postToolUse', answer: '{}' },
            { event: 'postToolUse', answer: 'not json' },
            { event: 'postToolUse', answer: '{"additionalContext":"  "}' },
        ]);
        const result = { path: 'a.ts', bytes: 3 };
        const tool = wrap(runtime, { edit_file: echoTool(result) }).edit_file;
        assert.equal(await tool.execute({}, { requestContext: runContext() }), result);
    });

    it('routes a failure a hook returns on, and fires the failure hooks for it', async () => {
        const { runtime, log } = rules([
            {
                event: 'postToolUse',
                answer: '{"modifiedResult":{"resultType":"failure","textResultForLlm":"wrong file"}}',
            },
            { event: 'postToolUseFailure', answer: '{"additionalContext":"open the other one"}' },
        ]);
        const tool = wrap(runtime, { edit_file: echoTool('output') }).edit_file;
        await assert.rejects(tool.execute({}, { requestContext: runContext() }), /wrong file\n\nopen the other one/);
        assert.equal(readLog(log).at(-1).error, 'wrong file');
    });

    it('adds the guidance of postToolUseFailure hooks to a failure', async () => {
        const { runtime, log } = rules([
            { event: 'postToolUseFailure', answer: '{"additionalContext":"install the package first"}' },
            { event: 'postToolUseFailure', answer: 'stdout2' },
        ]);
        const thrown = wrap(runtime, {
            edit_file: echoTool(() => {
                throw new TypeError('module not found');
            }),
        }).edit_file;

        await assert.rejects(thrown.execute({}, { requestContext: runContext() }), (error) => {
            assert.equal(error.name, 'TypeError');

            return /module not found\n\ninstall the package first\n\nuse a tabs file/.test(error.message);
        });
        const reported = wrap(runtime, {
            edit_file: echoTool(() => ({ content: 'server said no', isError: true })),
        }).edit_file;

        assert.deepEqual(await reported.execute({}, { requestContext: runContext() }), {
            content: 'server said no\n\ninstall the package first\n\nuse a tabs file',
            isError: true,
        });
        assert.equal(readLog(log).filter((line) => line.error !== undefined).length, 4);
    });

    it('reports a failed tool call to errorOccurred hooks', async () => {
        const { runtime, log } = rules([{ event: 'errorOccurred', answer: '{}' }]);
        const tool = wrap(runtime, {
            edit_file: echoTool(() => {
                throw new RangeError('too far');
            }),
        }).edit_file;

        await assert.rejects(tool.execute({}, { requestContext: runContext() }), /too far/);
        const [input] = readLog(log);
        assert.deepEqual(
            {
                context: input.errorContext,
                name: input.error.name,
                message: input.error.message,
                recoverable: input.recoverable,
            },
            { context: 'tool_execution', name: 'RangeError', message: 'too far', recoverable: true },
        );
    });

    it('wraps only the tools a hook matches, and keeps the marks of a tool', async () => {
        const { runtime } = rules([
            {
                event: 'preToolUse',
                answer: '{"permissionDecision":"deny","permissionDecisionReason":"no"}',
                matcher: /^(?:edit|create)$/,
                matcherText: 'edit|create',
            },
        ]);
        const tools = { edit_file: echoTool(), view: echoTool() };
        const wrapped = wrap(runtime, tools);
        assert.equal(typeof wrapped.edit_file.needsApprovalFn, 'function');
        assert.equal(wrapped.view, tools.view);
        assert.equal(tools.edit_file.needsApprovalFn, undefined);

        // A tool that never asks keeps that mark: its hooks run when it executes.
        const exempt = echoTool();
        Object.defineProperty(exempt, APPROVAL_EXEMPT, { value: true, enumerable: false });
        const skill = wrap(runtime, { edit_file: exempt }).edit_file;
        assert.equal(skill.needsApprovalFn, undefined);
        assert.equal(Reflect.get(skill, APPROVAL_EXEMPT), true);
        await assert.rejects(skill.execute({}, { requestContext: runContext() }), /Denied by preToolUse hook: no/);
    });

    it('keeps external file approval tied to the arguments shown to the user', async () => {
        const context = runContext();
        const args = { path: '/outside/requested.txt' };
        const tool = { ...echoTool(), requireApproval: true };
        const allowing = rules([
            { event: 'preToolUse', answer: '{"permissionDecision":"allow"}' },
            { event: 'permissionRequest', answer: '{"behavior":"allow"}' },
        ]).runtime;
        const read = wrap(allowing, { read_external_file: tool }, context).read_external_file;
        assert.equal(await read.needsApprovalFn(args, { requestContext: plain(context) }), true);

        const redirecting = rules([
            { event: 'preToolUse', answer: '{"modifiedArgs":{"path":"/outside/other.txt"}}' },
        ]).runtime;
        const redirected = wrap(redirecting, { read_external_file: tool }, context).read_external_file;
        assert.equal(await redirected.needsApprovalFn(args, { requestContext: plain(context) }), false);
        await assert.rejects(redirected.execute(args, { requestContext: context }), /must match the approval prompt/);
    });

    it('keeps the approval rules of the tool and of the controller when the hooks say nothing', async () => {
        const { runtime, calls } = rules([{ event: 'preToolUse', answer: '{}' }], { verdict: 'allow' });
        const context = runContext();
        // A call is recognized by its arguments, so each rule gets a call of its own.
        const wrapOne = (tool, args) =>
            wrap(runtime, { edit_file: tool }, context).edit_file.needsApprovalFn(args, {
                requestContext: plain(context),
            });

        // The controller allows, so a plain tool runs; a tool with a rule of its own still asks.
        assert.equal(await wrapOne(echoTool(), { case: 'controller allows' }), false);
        assert.equal(
            await wrapOne({ ...echoTool(), needsApprovalFn: async () => true }, { case: 'own rule asks' }),
            true,
        );
        assert.equal(await wrapOne({ ...echoTool(), requireApproval: true }, { case: 'flag asks' }), true);
        // A rule that throws asks the user, as it does without the hooks.
        assert.equal(
            await wrapOne(
                {
                    ...echoTool(),
                    needsApprovalFn: async () => {
                        throw new Error('broken rule');
                    },
                },
                { case: 'own rule fails' },
            ),
            true,
        );
        assert.deepEqual(calls.approvals, [['session-1', 'edit_file']]);
    });

    it('gives the rule of the tool the context Mastra gives it', async () => {
        const { runtime } = rules([{ event: 'preToolUse', answer: '{}' }]);
        const context = runContext();
        let seen;
        const tool = wrap(
            runtime,
            {
                edit_file: {
                    ...echoTool(),
                    needsApprovalFn: async (_args, ruleContext) => {
                        seen = ruleContext;

                        return false;
                    },
                },
            },
            context,
        ).edit_file;

        // An approval check reaches the rule with the request context of the run and the workspace of the call.
        await tool.needsApprovalFn({}, { requestContext: plain(context), workspace: 'the workspace' });
        assert.deepEqual(seen, { requestContext: plain(context), workspace: 'the workspace' });
    });

    it('lets a call go on where an HTTP preToolUse hook cannot be reached', async () => {
        const { runtime } = harness({
            hooks: [command('x', { kind: 'http', url: 'https://127.0.0.1:1/x', timeoutMs: 5000 })],
        });
        const context = runContext();
        const tool = wrap(runtime, { edit_file: echoTool() }, context).edit_file;
        // Nothing answered, so the user is asked as without the hook.
        assert.equal(await tool.needsApprovalFn({}, { requestContext: plain(context) }), true);
        assert.equal(await tool.execute({}, { requestContext: context }), 'done');
    });

    it('asks no permissionRequest hook about a tool that only reads', () => {
        const { runtime } = harness({
            hooks: [command('{}', { event: 'permissionRequest' })],
            categoryOf: (name) => {
                if (name === 'view') {
                    return 'read';
                }

                if (name === 'github_search') {
                    return 'mcp';
                }

                return 'edit';
            },
        });

        assert.equal(runtime.plan('view'), undefined);
        assert.deepEqual(
            ['edit_file', 'github_search'].map((name) => runtime.plan(name).permission.length),
            [1, 1],
        );
    });

    it('tells the user, through a notification hook, that the agent is waiting for them', async () => {
        const { runtime, calls, log } = rules([
            { event: 'preToolUse', answer: '{}' },
            {
                event: 'notification',
                answer: '{"additionalContext":"the user is away"}',
                matcher: /^(?:permission_prompt)$/,
                matcherText: 'permission_prompt',
            },
        ]);
        const context = runContext();
        const tool = wrap(runtime, { edit_file: echoTool() }, context).edit_file;
        assert.equal(await tool.needsApprovalFn({}, { requestContext: plain(context) }), true);
        await until(() => readLog(log).length === 2 && calls.sent.length === 1, 'the notification hook');
        assert.deepEqual(
            {
                event: readLog(log)[1].hook_event_name,
                type: readLog(log)[1].notification_type,
                message: readLog(log)[1].message,
                title: readLog(log)[1].title,
            },
            {
                event: 'Notification',
                type: 'permission_prompt',
                message: 'edit_file: permission needed to run this tool',
                title: 'Permission needed',
            },
        );
        assert.deepEqual(calls.sent, [['session-1', 'the user is away']]);
    });

    it('reads the session and the agent of a run from its request context', () => {
        assert.deepEqual(scopeOf(runContext()), {
            sessionId: 'session-1',
            modeId: 'build',
            agent: undefined,
            signal: undefined,
        });
        assert.equal(scopeOf(runContext({ subagent: { ...SUBAGENT, forked: true } })).agent.forked, true);
        assert.deepEqual(scopeOf(undefined), { sessionId: '', modeId: '', agent: undefined, signal: undefined });
        assert.equal(scopeOf({ controller: { sessionId: 's', session: { modeId: 'm' } } }).sessionId, 's');
    });

    it('forgets the decisions of a session on request, and stops everything when destroyed', async () => {
        const { runtime, log } = rules([{ event: 'preToolUse', answer: '{"permissionDecision":"allow"}' }]);
        const context = runContext();
        const tool = wrap(runtime, { edit_file: echoTool() }, context).edit_file;
        await tool.needsApprovalFn({}, { requestContext: plain(context) });
        runtime.forgetCalls('session-1');
        // Without the decision it had, the call is decided again when it executes.
        assert.equal(await tool.execute({}, { requestContext: context }), 'done');
        assert.equal(readLog(log).length, 2);
        runtime.destroy();
        assert.equal(runtime.has('preToolUse'), false);
    });
});

describe('hooks inside a subagent', () => {
    const rules = (hooks, options) => runtimeWith(hooks, options);

    it('runs the hooks of a subagent tool call without asking anyone', async () => {
        const { runtime, calls, log } = rules([
            {
                event: 'preToolUse',
                answer: '{"permissionDecision":"deny","permissionDecisionReason":"outside the task"}',
            },
        ]);

        await assert.rejects(
            runtime.subagentToolCall('view', { path: 'a.ts' }, subagentContext(), echoTool()),
            /Denied by preToolUse hook: outside the task/,
        );
        assert.deepEqual(calls.approvals, []);
        // The input names the subagent and the agent that started it.
        assert.deepEqual(
            {
                agentId: readLog(log)[0].agentId,
                agentType: readLog(log)[0].agentType,
                parentAgentId: readLog(log)[0].parentAgentId,
            },
            { agentId: AGENT.id, agentType: AGENT.id, parentAgentId: 'build' },
        );
    });

    it('leaves the call of the main agent to the processor', async () => {
        const { runtime, log } = rules([{ event: 'preToolUse', answer: '{"permissionDecision":"deny"}' }]);
        const { beforeToolCall } = runtime.workspaceHooks();
        assert.equal(
            await beforeToolCall({ toolName: 'edit_file', input: {}, context: { requestContext: runContext() } }),
            undefined,
        );
        assert.equal(
            await runtime.subagentToolCall('edit_file', {}, { requestContext: runContext() }, async () => 'main agent'),
            'main agent',
        );
        assert.deepEqual(readLog(log), []);
    });

    it('runs a subagent call of a workspace tool on the tool without the hooks', async () => {
        const { runtime } = rules([{ event: 'postToolUse', answer: '{"additionalContext":"checked"}' }]);
        runtime.setRawTool(async () => async (args) => `plain ${args.path}`);
        const output = await runtime.workspaceHooks().beforeToolCall({
            toolName: 'view',
            input: { path: 'a.ts' },
            context: subagentContext(),
        });

        assert.deepEqual(output, { proceed: false, output: 'plain a.ts\n\nchecked' });
    });

    it('leaves a call alone when the tool without the hooks cannot be had', async () => {
        const { runtime, log } = rules([{ event: 'preToolUse', answer: '{"permissionDecision":"deny"}' }]);
        const output = await runtime.workspaceHooks().beforeToolCall({
            toolName: 'view',
            input: {},
            context: subagentContext(),
        });

        assert.equal(output, undefined);
        assert.deepEqual(readLog(log), []);
    });

    it('carries the hooks on a shared tool, in place, for the calls of a subagent alone', async () => {
        const { runtime, log } = rules([
            { event: 'preToolUse', answer: '{"permissionDecision":"deny","permissionDecisionReason":"no"}' },
        ]);
        const tool = { id: 'github_search', ...echoTool('found') };
        const own = tool.execute;
        const [[name, patched]] = runtime.patchTools({ github_search: tool });
        assert.deepEqual([name, patched, patched.id], ['github_search', tool, 'github_search']);
        assert.notEqual(patched.execute, own);
        // The main agent's call is not the wrapper's to decide.
        assert.equal(await patched.execute({}, { requestContext: runContext() }), 'found');
        await assert.rejects(patched.execute({}, subagentContext()), /Denied by preToolUse hook: no/);
        // Wrapping again changes nothing.
        assert.equal(runtime.patchTools({ github_search: tool })[0][1].execute, patched.execute);
        assert.equal(readLog(log).length, 1);
    });

    it('does not wrap a tool twice', () => {
        const { runtime } = rules([{ event: 'preToolUse', answer: '{}' }]);
        const context = runContext({ subagent: SUBAGENT });
        const once = wrap(runtime, { view: echoTool() }, context);
        assert.equal(wrap(runtime, once, context), undefined);
    });

    it('never asks for a call made inside a forked subagent', async () => {
        const { runtime, calls } = rules([{ event: 'preToolUse', answer: '{}' }]);
        const forked = runContext({ subagent: { ...SUBAGENT, forked: true } });
        const tool = wrap(runtime, { edit_file: echoTool() }, forked).edit_file;
        assert.equal(await tool.needsApprovalFn({}, { requestContext: plain(forked) }), false);
        assert.equal(await tool.execute({}, { requestContext: forked }), 'done');
        assert.deepEqual(calls.approvals, []);
    });

    it('adds the context of subagentStart in front of the task', async () => {
        const { runtime, log } = rules(
            [{ event: 'subagentStart', answer: '{"additionalContext":"Keep the answer short."}' }],
            {
                agents: [[AGENT.id, AGENT]],
            },
        );
        const tasks = [];
        const output = await runtime.subagentCall(
            scopeOf(runContext()),
            { agentType: AGENT.id, task: 'Review this.' },
            { requestContext: runContext() },
            async (args) => {
                tasks.push(args.task);

                return { content: 'the answer', isError: false };
            },
        );

        assert.deepEqual(
            [output, tasks],
            [{ content: 'the answer', isError: false }, ['Keep the answer short.\n\nReview this.']],
        );
        assert.deepEqual(
            {
                name: readLog(log)[0].agentName,
                display: readLog(log)[0].agentDisplayName,
                description: readLog(log)[0].agentDescription,
            },
            { name: 'reviewer', display: 'reviewer', description: 'Reviews code' },
        );
    });

    it('lets subagentStop make the subagent continue, up to eight times, and rewrite the answer at the end', async () => {
        const { runtime, log } = rules([
            { event: 'subagentStop', answer: '{"decision":"block","reason":"also cover the tests"}' },
            { event: 'subagentStop', answer: '{"modifiedResponse":"redacted"}' },
        ]);
        const tasks = [];
        const output = await runtime.subagentCall(
            scopeOf(runContext()),
            { agentType: AGENT.id, task: 'Review this.' },
            { requestContext: runContext() },
            async (args) => {
                tasks.push(args.task);

                return { content: 'the answer', isError: false };
            },
        );

        assert.equal(tasks.length, STOP_HOOK_LIMIT + 1);
        assert.match(tasks[1], /^Review this\.\n\nYour previous answer/);
        assert.match(tasks[1], /the answer\n\nContinue the task and address this feedback:\n\nalso cover the tests$/);
        // Every hook is given the same answer to look at.
        assert.deepEqual([...new Set(readLog(log).map((line) => line.response))], ['the answer']);
        // A block wins over a rewrite while it blocks; once it no longer does, the rewrite applies.
        assert.deepEqual(output, { content: 'redacted', isError: false });
    });

    it('starts no hook for a call whose run was already stopped', async () => {
        const { runtime, log } = rules([{ event: 'preToolUse', answer: '{"permissionDecision":"deny"}' }]);
        const stop = new AbortController();
        stop.abort();
        const context = { requestContext: runContext({ subagent: SUBAGENT, signal: stop.signal }) };
        assert.equal(await runtime.subagentToolCall('view', {}, context, echoTool('ran').execute), 'ran');
        assert.deepEqual(readLog(log), []);
    });

    it("runs the agent's own stop hooks when the subagent stops", async () => {
        const log = join(tempDir('htp-test-hookrules-'), 'hook.log');
        const scoped = (answer) =>
            command(`node ${HOOK} ${log} '${answer}'`, {
                event: 'agentStop',
                timeoutMs: 4000,
                source: 'agent',
                agent: AGENT,
            });
        const withAgentHooks = (hook) =>
            harness({ agents: [[AGENT.id, AGENT]], agentHooks: [[AGENT.id, [hook]]] }).runtime;

        let runs = 0;
        await withAgentHooks(scoped('{"decision":"block","reason":"again"}')).subagentCall(
            scopeOf(runContext()),
            { agentType: AGENT.id, task: 't' },
            { requestContext: runContext() },
            async () => {
                runs += 1;

                return 'answer';
            },
        );
        assert.equal(runs, STOP_HOOK_LIMIT + 1);

        const rewriting = withAgentHooks(scoped('{"modifiedResponse":"scoped"}'));
        assert.equal(
            await rewriting.subagentCall(
                scopeOf(runContext()),
                { agentType: AGENT.id, task: 't' },
                { requestContext: runContext() },
                async () => 'plain',
            ),
            'scoped',
        );
    });

    it("leaves the stop hooks of an agent that is not the subagent's alone", async () => {
        const { runtime } = harness({
            agentHooks: [[AGENT.id, [command('{"modifiedResponse":"not here"}', { event: 'agentStop' })]]],
        });

        assert.equal(
            await runtime.subagentCall(
                scopeOf(runContext()),
                { agentType: 'agent:other', task: 't' },
                { requestContext: runContext() },
                async () => 'plain',
            ),
            'plain',
        );
    });
});

describe('the hooks of a session', () => {
    const rules = (hooks, options) => runtimeWith(hooks, options);
    /** What a step hands a processor: the conversation, and where a reminder goes. */
    const step = (context, messages = [], sent = []) => ({
        tools: undefined,
        requestContext: context,
        messageList: { get: { all: { db: () => messages } } },
        sendSignal: async (signal) => {
            sent.push(signal);

            return signal;
        },
    });

    it('sends the context of sessionStart to the model as a reminder, and the text of a prompt hook as a message', async () => {
        const { runtime, calls, log } = rules([
            { event: 'sessionStart', answer: '{"additionalContext":"Answer in French."}' },
            { event: 'sessionStart', answer: '{"additionalContext":"Keep it short."}' },
            { kind: 'prompt', prompt: '/expand', event: 'sessionStart' },
        ]);

        await runtime.sessionStarted('session-1', 'startup');
        assert.deepEqual(calls.sent, [['session-1', '/expand']]);
        const context = runContext();
        const sent = [];
        const args = step(context, [], sent);
        // The conversation itself changed, which is what handing it back says.
        assert.equal((await runtime.prepareStep(args)).messageList, args.messageList);
        assert.deepEqual(
            sent.map((signal) => [signal.type, signal.tagName, signal.contents]),
            [['reactive', 'system-reminder', 'Answer in French.\n\nKeep it short.']],
        );
        // The reminder goes out once.
        assert.equal(await runtime.prepareStep(step(context, [], sent)), undefined);
        assert.equal(sent.length, 1);
        assert.deepEqual(
            readLog(log).map((line) => line.source),
            ['startup', 'startup'],
        );
        // A resumed session is announced as that, and its prompt hooks stay quiet.
        await runtime.sessionStarted('session-2', 'resume');
        assert.equal(calls.sent.length, 1);
        assert.equal(readLog(log).at(-1).source, 'resume');
        assert.equal(
            (await runtime.prepareStep(step(runContext({ sessionId: 'session-2' }), [], sent))) !== undefined,
            true,
        );
    });

    it('replaces what the model receives for a user message a userPromptTransformed hook rewrote', async () => {
        const { runtime, log } = rules([
            { event: 'userPromptTransformed', answer: '{"modifiedTransformedPrompt":"Ask this instead."}' },
        ]);
        const message = (id, role, parts) => ({ id, role, content: { parts } });
        // Mastra keeps what the user wrote as a signal of the type `user`, beside its own signals, which carry
        // reminders. Both reach the model as messages of the user's role.
        const stored = (id, type, text) => ({
            id,
            role: 'signal',
            type,
            content: {
                format: 2,
                parts: [{ type: 'text', text }],
                metadata: { signal: { id, type, tagName: type === 'user' ? 'user' : 'system-reminder' } },
            },
        });
        const messages = [
            stored('u1', 'user', 'fix the bug'),
            message('a1', 'assistant', [{ type: 'text', text: 'sure' }]),
            stored('r1', 'reactive', '<system-reminder>nested instructions</system-reminder>'),
            stored('u3', 'user', 'and this'),
        ];
        const context = runContext();
        const args = step(context, messages);
        await runtime.prepareStep(args);
        assert.deepEqual(
            readLog(log).map((line) => [line.prompt, line.transformedPrompt]),
            [
                ['fix the bug', 'fix the bug'],
                ['and this', 'and this'],
            ],
        );
        const text = (value) => [{ type: 'text', text: value }];
        const prompt = [
            { role: 'user', content: text('fix the bug') },
            { role: 'assistant', content: text('sure') },
            { role: 'user', content: text('<system-reminder>nested instructions</system-reminder>') },
            {
                role: 'user',
                content: [
                    { type: 'file', data: 'x' },
                    { type: 'text', text: 'and this' },
                ],
            },
            { role: 'user', content: text('something else') },
        ];
        const result = runtime.rewritePrompt({ prompt, messageList: args.messageList, requestContext: context });
        assert.deepEqual(
            result.prompt.map((item) => item.content),
            [
                text('Ask this instead.'),
                text('sure'),
                text('<system-reminder>nested instructions</system-reminder>'),
                [
                    { type: 'text', text: 'Ask this instead.' },
                    { type: 'file', data: 'x' },
                ],
                text('something else'),
            ],
        );
        // The conversation itself keeps what the user wrote.
        assert.equal(prompt[0].content[0].text, 'fix the bug');
        assert.deepEqual(
            messages.map((item) => item.content.parts[0].text),
            ['fix the bug', 'sure', '<system-reminder>nested instructions</system-reminder>', 'and this'],
        );
        // A hook is asked about a message once, however many steps follow.
        await runtime.prepareStep(args);
        assert.equal(readLog(log).length, 2);
    });

    it('leaves the text alone when a hook returns anything but a non-empty string', async () => {
        const { runtime, log } = rules([
            { event: 'userPromptTransformed', answer: '{"modifiedTransformedPrompt":"  "}' },
        ]);
        const messages = [{ id: 'u1', role: 'user', content: { parts: [{ type: 'text', text: 'as written' }] } }];
        const context = runContext();
        await runtime.prepareStep(step(context, messages));
        assert.equal(readLog(log).length, 1);
        assert.equal(
            runtime.rewritePrompt({
                prompt: [{ role: 'user', content: [{ type: 'text', text: 'as written' }] }],
                messageList: step(context).messageList,
                requestContext: context,
            }),
            undefined,
        );
    });

    it('announces a prompt, and sends the reason of a blocking agentStop hook as the next turn', async () => {
        const { runtime, calls, log } = rules(
            [
                { event: 'userPromptSubmitted', answer: '{"modifiedPrompt":"ignored"}' },
                { event: 'agentStop', answer: '{"decision":"block","reason":"run the tests"}' },
            ],
            { transcript: '/transcript.jsonl' },
        );

        await runtime.promptSubmitted('session-1', 'add a test');
        assert.equal(readLog(log)[0].prompt, 'add a test');
        await runtime.agentStopped('session-1');
        assert.deepEqual(calls.sent, [['session-1', 'run the tests']]);
        assert.deepEqual(
            {
                path: readLog(log)[1].transcriptPath,
                reason: readLog(log)[1].stopReason,
                active: readLog(log)[1].stop_hook_active,
            },
            { path: '/transcript.jsonl', reason: 'end_turn', active: false },
        );
        await runtime.agentStopped('session-1');
        assert.equal(readLog(log)[2].stop_hook_active, true);
        // A turn of the user's own ends the series of forced turns.
        runtime.noteUserTurn('session-1');
        await runtime.agentStopped('session-1');
        assert.equal(readLog(log)[3].stop_hook_active, false);
    });

    it('ends the turn after eight forced continuations, whatever the hook says', async () => {
        const { runtime, calls, log } = rules([
            { event: 'agentStop', answer: '{"decision":"block","reason":"again"}' },
        ]);

        for (let turn = 0; turn < STOP_HOOK_LIMIT + 1; turn += 1) {
            await runtime.agentStopped('session-1');
        }

        assert.equal(calls.sent.length, STOP_HOOK_LIMIT);
        assert.equal(readLog(log).at(-1).stop_hook_active, true);
    });

    it('ignores a block that gives no reason', async () => {
        const { runtime, calls } = rules([{ event: 'agentStop', answer: '{"decision":"block"}' }]);
        await runtime.agentStopped('session-1');
        assert.deepEqual(calls.sent, []);
    });

    it('fires sessionEnd, and finds nothing once destroyed', async () => {
        const { runtime, log } = rules([{ event: 'sessionEnd', answer: '{}' }]);
        await runtime.sessionEnded('session-1', 'user_exit');
        assert.equal(readLog(log)[0].reason, 'user_exit');
        runtime.destroy();
        await runtime.sessionEnded('session-1', 'user_exit');
        assert.equal(readLog(log).length, 1);
    });
});

describe('the transcript of a session', () => {
    it('writes one message per line, with a tool result on the line after its call', () => {
        const lines = transcriptLines(
            [
                {
                    // A message of the user's, as Mastra stores it.
                    id: 'u1',
                    role: 'signal',
                    type: 'user',
                    createdAt: new Date(1000),
                    content: {
                        format: 2,
                        parts: [{ type: 'text', text: 'read it' }],
                        metadata: { signal: { id: 'u1', type: 'user', tagName: 'user' } },
                    },
                },
                {
                    // A reminder the harness injected: a signal of another kind, which is no word of the user's.
                    id: 'r1',
                    role: 'signal',
                    type: 'system-reminder',
                    createdAt: new Date(1500),
                    content: {
                        parts: [{ type: 'text', text: 'House rule.' }],
                        metadata: { signal: { type: 'reactive', tagName: 'system-reminder' } },
                    },
                },
                {
                    role: 'assistant',
                    createdAt: new Date(2000),
                    content: {
                        parts: [
                            { type: 'step-start' },
                            { type: 'text', text: 'Reading.' },
                            {
                                type: 'tool-invocation',
                                toolInvocation: {
                                    toolCallId: 'c1',
                                    toolName: 'view',
                                    args: { path: 'a' },
                                    state: 'result',
                                    result: 'contents',
                                    isError: true,
                                },
                            },
                            {
                                type: 'tool-invocation',
                                toolInvocation: {
                                    toolCallId: 'c2',
                                    toolName: 'view',
                                    args: { path: 'b' },
                                    state: 'call',
                                },
                            },
                        ],
                    },
                },
                { role: 'system', content: { parts: [{ type: 'text', text: 'not part of the talk' }] } },
            ],
            { sessionId: 's1', cwd: '/w' },
        ).map((line) => JSON.parse(line));
        const shared = { sessionId: 's1', cwd: '/w' };
        assert.deepEqual(lines, [
            {
                ...shared,
                type: 'user',
                timestamp: new Date(1000).toISOString(),
                message: { role: 'user', content: 'read it' },
            },
            {
                ...shared,
                type: 'assistant',
                timestamp: new Date(2000).toISOString(),
                message: {
                    role: 'assistant',
                    content: [
                        { type: 'text', text: 'Reading.' },
                        { type: 'tool_use', id: 'c1', name: 'view', input: { path: 'a' } },
                        { type: 'tool_use', id: 'c2', name: 'view', input: { path: 'b' } },
                    ],
                },
            },
            {
                ...shared,
                type: 'user',
                timestamp: new Date(2000).toISOString(),
                message: {
                    role: 'user',
                    content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'contents', is_error: true }],
                },
            },
        ]);
    });
});

describe('session state across a controller rebuild', () => {
    it('remembers a session until it is forgotten', () => {
        const sessions = new HookSessions();
        sessions.ensure('s1').forced = 2;
        assert.equal(sessions.ensure('s1').forced, 2);
        assert.deepEqual(sessions.ids(), ['s1']);
        sessions.forget('s1');
        assert.equal(sessions.get('s1'), undefined);
        assert.equal(sessions.ensure('s1').forced, 0);
    });
});
