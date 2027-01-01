// End-to-end tests of Copilot hooks in the agent runtime process: the hooks a folder declares, read on a refresh and
// run by the real agent loop around tool calls, prompts, turns, subagents and sessions. The command hook they
// configure is `helpers/hook.cjs`: it logs the input it reads and answers as it is told.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspace } from './helpers/fixture.mjs';
import { delay, observe, startRuntime } from './helpers/runtime.mjs';

const SCRIPTED = 'mock/scripted';
const HOOK = fileURLToPath(new URL('./helpers/hook.mjs', import.meta.url));
const encode = encodeURIComponent;

/** The command of a hook that logs its input and answers `answer`. */
const hookCommand = (log, answer) => `node ${HOOK} ${log} '${answer}'`;

/** What a hook logged, as the JSON objects it read; nothing yet when there is no log. */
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

describe('hooks in the agent runtime', () => {
    let runtime;
    let workspace;
    let controllerId;
    let userHome;
    /** Logs of the hooks, outside the workspace so that they are not a change of it. */
    let logs;
    let log;

    const sessionClient = (sessionId) => runtime.client.getAgentController(controllerId).session(sessionId);
    const file = (relative) => join(workspace.root, relative);
    /** The statuses of the sessions of the workspace. */
    const statuses = async () =>
        (await runtime.call('GET', `/htp/sessions?workspace=${encode(workspace.root)}`)).map(
            (session) => session.status,
        );

    /**
     * Waits until every session of the workspace is idle and stays so: a hook may start another turn a moment
     * after one ended.
     */
    async function quiet() {
        let idleSince;

        for (const start = performance.now(); ; await delay(150)) {
            const current = await statuses();

            if (current.every((status) => status === 'idle')) {
                idleSince ??= performance.now();

                if (performance.now() - idleSince > 800) {
                    return;
                }
            } else {
                idleSince = undefined;
            }

            if (performance.now() - start > 60000) {
                throw new Error(`Timed out waiting for the sessions to be idle. Statuses: ${current.join(', ')}`);
            }
        }
    }

    /** Has the workspace read its files again. A controller is not replaced while a run is going, so it waits. */
    const refresh = async () => {
        await quiet();
        const result = await runtime.call('POST', '/htp/workspaces/refresh', { path: workspace.root });
        assert.equal(result.rebuilt, true, 'the workspace was rebuilt');

        return result;
    };
    const customizations = async () => runtime.call('GET', `/htp/customizations?workspace=${encode(workspace.root)}`);

    /** Puts a configuration file into the workspace for the time `run` takes, and has the workspace read it. */
    async function withConfig(relative, data, run) {
        const target = file(relative);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, typeof data === 'string' ? data : JSON.stringify(data, null, 4));

        try {
            await refresh();

            return await run();
        } finally {
            rmSync(target, { force: true });
            await refresh();
        }
    }

    /**
     * Puts a hook file into the workspace for the time `run` takes. Its hooks log to a file of the test's own, which
     * `hooksOf` is given to point them at.
     */
    const withHooks = (name, hooksOf, run) => {
        log = join(logs, `${name}.log`);
        rmSync(log, { force: true });

        return withConfig(`.github/hooks/${name}.json`, { version: 1, hooks: hooksOf(log) }, run);
    };

    const newSession = (extra = {}) =>
        runtime.call('POST', '/htp/sessions', { workspacePath: workspace.root, modelId: SCRIPTED, ...extra });

    /**
     * Sends a message and resolves when its turn has ended, approving each tool that asks on the way. It waits for
     * the events that come after the last one it looked at, since an approval stays in the stream once handled.
     */
    async function turn(session, content) {
        const observed = observe(runtime.client, controllerId, session.id);

        try {
            await runtime.call('POST', `/htp/sessions/${session.id}/messages`, {
                workspacePath: workspace.root,
                content,
            });
            const approvals = [];
            const next = async () => {
                const seen = () =>
                    observed.events.filter(
                        (event) => event.type === 'tool_approval_required' || event.type === 'agent_end',
                    );
                const before = approvals.length;

                return eventually(
                    seen,
                    (events) => events.length > before,
                    'an approval request or the end of the turn',
                ).then((events) => events[before]);
            };

            for (;;) {
                const event = await next();

                if (event.type === 'agent_end') {
                    return { events: observed.events, approvals, end: event, text: await assistantText(session.id) };
                }

                approvals.push(event);
                const response = await sessionClient(session.id).approveTool(event.toolCallId, true);
                assert.equal(response.ok, true, `approving ${event.toolName}: ${JSON.stringify(response)}`);
            }
        } finally {
            observed.close();
        }
    }

    async function storedMessages(sessionId) {
        const page = await sessionClient(sessionId).listMessages(sessionId);

        return Array.isArray(page) ? page : page.messages;
    }

    /** Text the assistant wrote in a session so far. */
    async function assistantText(sessionId) {
        const parts = (message) => {
            const { content } = message;

            if (typeof content === 'string') {
                return [content];
            }

            return (Array.isArray(content) ? content : (content?.parts ?? [])).map((part) => part.text ?? '');
        };

        return (await storedMessages(sessionId))
            .filter((message) => message.role === 'assistant')
            .flatMap((message) => parts(message))
            .filter(Boolean)
            .join('\n');
    }

    /**
     * What the user wrote in a session, in order. Mastra keeps a message of the user's as a signal of the type
     * `user`, beside its own signals that carry reminders.
     */
    async function userTexts(sessionId) {
        return [...(await storedMessages(sessionId))]
            .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
            .filter((message) => message.role === 'user' || message.content?.metadata?.signal?.type === 'user')
            .map((message) => (Array.isArray(message.content) ? message.content : (message.content?.parts ?? [])))
            .map((parts) => parts.map((part) => part.text ?? '').join(''))
            .filter((text) => text.trim().length > 0);
    }

    /** The status of a session as the sidebar lists it. */
    async function sessionStatus(sessionId) {
        const sessions = await runtime.call('GET', `/htp/sessions?workspace=${encode(workspace.root)}`);

        return sessions.find((candidate) => candidate.id === sessionId)?.status;
    }

    /** Polls `read` until `accepts` takes its result. */
    async function eventually(read, accepts, label, timeoutMs = 20000) {
        for (const start = performance.now(); ; await delay(150)) {
            const value = await read();

            if (accepts(value)) {
                return value;
            }

            if (performance.now() - start > timeoutMs) {
                throw new Error(`Timed out waiting for ${label}. Last value: ${JSON.stringify(value)}`);
            }
        }
    }

    const waitIdle = async (sessionId) => {
        await eventually(
            () => sessionStatus(sessionId),
            (status) => status === 'idle',
            'the session to be idle',
        );
        await quiet();
    };

    before(async () => {
        userHome = mkdtempSync(join(tmpdir(), 'htp-test-home-'));
        logs = mkdtempSync(join(tmpdir(), 'htp-test-hooklogs-'));
        workspace = createWorkspace();
        // A hook of the user's own, for the end of a session. It is there before the runtime starts: a chat
        // without a folder reads the user's configuration once, when it is first used.
        mkdirSync(join(userHome, '.copilot', 'hooks'), { recursive: true });
        writeFileSync(
            join(userHome, '.copilot', 'hooks', 'user.json'),
            JSON.stringify({
                version: 1,
                hooks: { sessionEnd: [{ command: hookCommand(join(logs, 'user.log'), '{}') }] },
            }),
        );
        rmSync(join(logs, 'user.log'), { force: true });
        // The machine's own Copilot and user configuration must not leak into the test.
        runtime = await startRuntime({
            env: { HOME: userHome, COPILOT_HOME: join(userHome, '.copilot') },
        });
        await runtime.call('POST', '/htp/workspaces/open', { path: workspace.root, trusted: true });
        controllerId = (await runtime.call('GET', '/htp/bootstrap')).workspaces.find(
            (candidate) => candidate.path === workspace.root,
        ).controllerId;
    });

    after(async () => {
        if (runtime) {
            const output = await runtime.stop();

            if (process.env.HTP_TEST_LOG) {
                console.log(output);
            }
        }

        for (const dir of [workspace?.root, userHome, logs]) {
            if (dir) {
                rmSync(dir, { recursive: true, force: true });
            }
        }
    });

    it('lists the hook of the user, and nothing of the folder, where the folder declares none', async () => {
        assert.deepEqual(
            (await customizations()).hooks.map((hook) => [hook.event, hook.source, hook.enabled]),
            [['sessionEnd', 'user', true]],
        );
        assert.deepEqual((await customizations()).hookIssues, []);
        const session = await newSession();
        const { events, text } = await turn(session, 'Open it [mock:inspect] check "src/feature/feature.ts"');
        assert.equal(
            events.some((event) => event.type === 'error'),
            false,
        );
        assert.match(text, /"src\/feature\/feature\.ts": present/);
    });

    it('denies a tool call a preToolUse hook refuses', () =>
        withHooks(
            'deny',
            (log) => ({
                preToolUse: [
                    {
                        matcher: 'view',
                        command: hookCommand(
                            log,
                            '{"permissionDecision":"deny","permissionDecisionReason":"locked by policy"}',
                        ),
                    },
                ],
            }),
            async () => {
                const session = await newSession();
                const { events } = await turn(session, 'Open it [mock:inspect] check "src/feature/feature.ts"');
                const end = events.find((event) => event.type === 'tool_end');
                assert.deepEqual(
                    {
                        call: events.find((event) => event.type === 'tool_start')?.toolName,
                        failed: end.isError,
                        deniedByUser: end.denied,
                    },
                    { call: 'view', failed: true, deniedByUser: undefined },
                );
                const [input] = readLog(log);
                assert.deepEqual(
                    {
                        event: input.hook_event_name,
                        tool: input.toolName,
                        args: input.toolArgs,
                        cwd: input.cwd,
                        session: input.sessionId,
                    },
                    {
                        event: undefined,
                        tool: 'view',
                        args: { path: 'src/feature/feature.ts' },
                        cwd: workspace.root,
                        session: session.id,
                    },
                );
                assert.equal(typeof input.timestamp, 'number');
            },
        ));

    it('lets hooks rewrite the arguments of a call and add to its result', () =>
        withHooks(
            'rewrite',
            (log) => ({
                preToolUse: [
                    {
                        matcher: 'create',
                        command: hookCommand(
                            log,
                            '{"modifiedArgs":{"path":"hook-note.md","content":"# Written by the hook\\n"}}',
                        ),
                    },
                ],
                postToolUse: [
                    { matcher: 'create|edit', command: hookCommand(log, '{"additionalContext":"Now run the tests."}') },
                ],
            }),
            async () => {
                const session = await newSession();
                const { events } = await turn(session, 'Take a note [mock:write]');
                assert.equal(readFileSync(file('hook-note.md'), 'utf8'), '# Written by the hook\n');
                assert.equal(existsSync(file('mock-note.md')), false, 'the call ran with the rewritten arguments');
                // The hooks after the call are told the arguments it ran with.
                assert.deepEqual(
                    readLog(log).map((line) => [line.toolName, line.toolArgs.path]),
                    [
                        ['create', 'mock-note.md'],
                        ['create', 'hook-note.md'],
                    ],
                );
                const end = events.find((event) => event.type === 'tool_end');
                assert.match(JSON.stringify(end.result), /Now run the tests\./);
            },
        ));

    it('asks the user when no hook decides, runs the hooks once only across the approval, and notifies', () =>
        withHooks(
            'ask',
            (log) => ({
                preToolUse: [{ matcher: 'bash', command: hookCommand(log, '{"permissionDecision":"ask"}') }],
                notification: [{ command: hookCommand(log, '{}') }],
            }),
            async () => {
                const session = await newSession();
                const { text, approvals } = await turn(session, 'Run it [mock:command]');
                assert.equal(approvals.length, 1);
                assert.match(text, /hello from the agent shell/);
                // The approval check runs before the call suspends and again when it resumes: the hooks still run once.
                await eventually(
                    () => readLog(log).length,
                    (count) => count >= 2,
                    'the notification hook',
                );
                assert.deepEqual(
                    readLog(log).map((line) => [
                        line.hook_event_name ?? 'preToolUse',
                        line.notification_type ?? line.toolName,
                    ]),
                    [
                        ['preToolUse', 'bash'],
                        ['Notification', 'permission_prompt'],
                    ],
                );
            },
        ));

    it('lets a permissionRequest hook approve a call the user would have been asked about', () =>
        withHooks(
            'approve',
            (log) => ({
                permissionRequest: [{ matcher: 'bash', command: hookCommand(log, '{"behavior":"allow"}') }],
            }),
            async () => {
                const session = await newSession();
                const { text, approvals } = await turn(session, 'Run it [mock:command]');
                assert.deepEqual(approvals, []);
                assert.match(text, /hello from the agent shell/);
                assert.equal(readLog(log)[0].toolName, 'bash');
            },
        ));

    it('stops the agent when a permissionRequest hook refuses with interrupt', () =>
        withHooks(
            'interrupt',
            (log) => ({
                permissionRequest: [
                    {
                        command: hookCommand(
                            log,
                            '{"behavior":"deny","message":"not on this machine","interrupt":true}',
                        ),
                    },
                ],
            }),
            async () => {
                const session = await newSession();
                const { text, approvals } = await turn(session, 'Run it [mock:command]');
                assert.deepEqual(approvals, []);
                assert.doesNotMatch(text, /hello from the agent shell/);
                await waitIdle(session.id);
            },
        ));

    it('adds the context of sessionStart hooks to the conversation, and sends the prompt of a prompt hook', () =>
        withHooks(
            'start',
            (log) => ({
                sessionStart: [
                    {
                        command: hookCommand(
                            log,
                            '{"additionalContext":"House rule: always mention the word TANGERINE."}',
                        ),
                    },
                    { type: 'prompt', prompt: 'Describe the repository' },
                ],
            }),
            async () => {
                const session = await newSession();
                // The prompt of the hook goes in as if the user typed it, and is answered without the user writing.
                await eventually(
                    () => assistantText(session.id),
                    (text) => /You said: \*Describe the repository\*/.test(text),
                    'the answer to the prompt of the hook',
                );
                await waitIdle(session.id);
                const { text } = await turn(session, '[mock:prompt] is "TANGERINE" a rule here?');
                assert.match(text, /"TANGERINE": present/);
                // The command hook ran once, when the session was created; the prompt hook has nothing to run.
                assert.deepEqual(
                    readLog(log).map((line) => line.source),
                    ['startup'],
                );
                // What the user wrote is still what they wrote.
                assert.deepEqual(await userTexts(session.id), [
                    'Describe the repository',
                    '[mock:prompt] is "TANGERINE" a rule here?',
                ]);
            },
        ));

    it('lets a userPromptTransformed hook change what the model receives, and not what the user wrote', () =>
        withHooks(
            'transform',
            (log) => ({
                userPromptTransformed: [
                    {
                        command: hookCommand(
                            log,
                            '{"modifiedTransformedPrompt":"[mock:prompt] is \\"KIWI\\" in the context?"}',
                        ),
                    },
                ],
            }),
            async () => {
                const session = await newSession();
                const { text } = await turn(session, '[mock:prompt] is "BANANA" in the context?');
                assert.match(text, /"KIWI": absent/);
                assert.doesNotMatch(text, /BANANA/);
                assert.deepEqual(await userTexts(session.id), ['[mock:prompt] is "BANANA" in the context?']);
            },
        ));

    it('continues the turn when an agentStop hook blocks, and says so to the hook the next time', () =>
        withHooks(
            'stop',
            (log) => ({
                agentStop: [
                    {
                        command: hookCommand(
                            log,
                            `once ${join(logs, 'stop.marker')}|{"decision":"block","reason":"[mock:prompt] and what about \\"CHERRY\\"?"}`,
                        ),
                    },
                ],
            }),
            async () => {
                const session = await newSession();
                await turn(session, '[mock:prompt] is "APPLE" here?');
                await waitIdle(session.id);
                assert.deepEqual(await userTexts(session.id), [
                    '[mock:prompt] is "APPLE" here?',
                    '[mock:prompt] and what about "CHERRY"?',
                ]);
                const inputs = readLog(log);
                assert.deepEqual(
                    inputs.map((line) => [line.stopReason, line.stop_hook_active]),
                    [
                        ['end_turn', false],
                        ['end_turn', true],
                    ],
                );
                // The hook is told where to read the conversation, and the transcript is there.
                assert.equal(dirname(inputs[0].transcriptPath), join(runtime.dataDir, 'transcripts'));
                const transcript = readFileSync(inputs[0].transcriptPath, 'utf8')
                    .trim()
                    .split('\n')
                    .map((line) => JSON.parse(line));

                // It is written again for each hook that asks for it, so it holds the conversation as it was then.
                assert.deepEqual(
                    transcript.map((line) => [line.type, line.message.role]),
                    [
                        ['user', 'user'],
                        ['assistant', 'assistant'],
                        ['user', 'user'],
                        ['assistant', 'assistant'],
                    ],
                );
                assert.equal(transcript[0].message.content, '[mock:prompt] is "APPLE" here?');
                assert.equal(transcript[2].message.content, '[mock:prompt] and what about "CHERRY"?');
            },
        ));

    it('ends the turn after eight continuations forced by an agentStop hook', () =>
        withHooks(
            'forever',
            (log) => ({
                agentStop: [{ command: hookCommand(log, '{"decision":"block","reason":"[mock:prompt] once more"}') }],
            }),
            async () => {
                const session = await newSession();
                await turn(session, '[mock:prompt] is "APPLE" here?');
                await eventually(
                    () => userTexts(session.id),
                    (texts) => texts.length >= 9,
                    'the forced turns',
                );
                await waitIdle(session.id);
                assert.equal((await userTexts(session.id)).length, 9);
                assert.equal(readLog(log).length, 9);
            },
        ));

    it('gives a subagent the context of subagentStart, and runs the hooks inside it', () =>
        withHooks(
            'subagent',
            (log) => ({
                subagentStart: [
                    { command: hookCommand(log, '{"additionalContext":"Project rule: cite \\"PINEAPPLE\\"."}') },
                ],
                preToolUse: [{ matcher: 'view', command: hookCommand(log, '{}') }],
            }),
            async () => {
                const session = await newSession();
                const { text } = await turn(session, 'Delegate [mock:subagent]');
                // The subagent repeated the task it was given, which carries the context in front of it.
                assert.match(
                    text,
                    /Task received: Project rule: cite "PINEAPPLE"\.\n\n\[mock:delegate\] Review the change\./,
                );
                const inside = readLog(log).find((line) => line.toolName === 'view');
                assert.deepEqual(
                    { agentId: inside.agentId, agentType: inside.agentType, parentAgentId: inside.parentAgentId },
                    { agentId: 'agent:reviewer', agentType: 'agent:reviewer', parentAgentId: 'build' },
                );
                assert.equal(readLog(log).find((line) => line.agentName).agentName, 'Reviewer');
            },
        ));

    it('gives a subagent a subagent starts the context of subagentStart, and runs the hooks inside it', () =>
        withHooks(
            'nested',
            (log) => ({
                subagentStart: [
                    { command: hookCommand(log, '{"additionalContext":"Project rule: cite \\"PINEAPPLE\\"."}') },
                ],
                preToolUse: [{ matcher: 'view', command: hookCommand(log, '{}') }],
            }),
            async () => {
                const session = await newSession();
                const { text } = await turn(session, '[mock:nesting-run]');
                // The reviewer, started by the delegator, repeated the task it was given, which carries the context.
                assert.match(
                    text,
                    /The reviewer answered: Task received: Project rule: cite "PINEAPPLE"\.\n\n\[mock:delegate\] Review the change\./,
                );
                // The only read is the reviewer's, two layers down, and the hook saw whose it was.
                const reads = readLog(log).filter((line) => line.toolName === 'view');
                assert.deepEqual(
                    reads.map((line) => [line.agentId, line.agentType]),
                    [['agent:reviewer', 'agent:reviewer']],
                );
            },
        ));

    /** Switches Code Mode on for `run`, and off again afterwards: the controllers are rebuilt either way. */
    async function withCodeMode(run) {
        await runtime.call('PUT', '/htp/settings', { codeMode: true });

        try {
            await run();
        } finally {
            await runtime.call('PUT', '/htp/settings', { codeMode: false });
            await refresh();
        }
    }

    it('runs the hooks of a tool that a Code Mode program calls', () =>
        withCodeMode(() =>
            withHooks(
                'code-mode',
                (log) => ({
                    preToolUse: [
                        { matcher: 'view', command: hookCommand(log, '{}') },
                        { matcher: 'find_files', command: hookCommand(log, '{}') },
                    ],
                }),
                async () => {
                    const session = await newSession();
                    const { text } = await turn(session, '[mock:code-view]');
                    assert.match(text, /^The program answered: ran, and returned/);
                    // No step processor sees the call from inside the program; the hook ran around it all the same.
                    assert.deepEqual(
                        readLog(log)
                            .filter((line) => line.toolName === 'view')
                            .map((line) => line.toolName),
                        ['view'],
                    );
                    // So it is for a program that a subagent runs, and the hook is told whose call it was. The hook
                    // hears of the call under the name Copilot gives the tool.
                    await turn(await newSession(), '[mock:seeker-code]');
                    assert.deepEqual(
                        readLog(log)
                            .filter((line) => line.toolName === 'glob')
                            .map((line) => [line.toolName, line.agentId, line.agentType]),
                        [['glob', 'agent:seeker', 'agent:seeker']],
                    );
                },
            ),
        ));

    it('refuses, from inside a Code Mode program too, what a preToolUse hook denies', () =>
        withCodeMode(() =>
            withHooks(
                'code-mode-deny',
                (log) => ({
                    preToolUse: [
                        {
                            matcher: 'view',
                            command: hookCommand(
                                log,
                                '{"permissionDecision":"deny","permissionDecisionReason":"not from a program"}',
                            ),
                        },
                    ],
                }),
                async () => {
                    const session = await newSession();
                    const { text } = await turn(session, '[mock:code-view]');
                    assert.equal(
                        text.trim(),
                        'The program answered: failed with Error: Denied by preToolUse hook: not from a program',
                    );
                },
            ),
        ));

    it('lets a subagentStop hook rewrite the answer the agent gets back', () =>
        withHooks(
            'subagent-stop',
            (log) => ({
                subagentStop: [{ command: hookCommand(log, '{"modifiedResponse":"REDACTED BY HOOK"}') }],
            }),
            async () => {
                const session = await newSession();
                const { text } = await turn(session, 'Delegate [mock:subagent]');
                assert.match(text, /REDACTED BY HOOK/);
                assert.doesNotMatch(text, /Task received/);
                assert.equal(readLog(log)[0].response.startsWith('Task received: [mock:delegate]'), true);
            },
        ));

    it('keeps one transcript ID for a nested subagent continued by a stop hook', () =>
        withHooks(
            'nested-subagent-stop',
            (log) => ({
                subagentStop: [
                    {
                        command: hookCommand(
                            log,
                            `once ${join(logs, 'nested-subagent-stop.marker')}|{"decision":"block","reason":"Check the change again."}`,
                        ),
                    },
                ],
            }),
            async () => {
                const session = await newSession();
                const lifecycle = async () => {
                    const { events } = await turn(session, '[mock:nesting-run]');
                    await waitIdle(session.id);

                    return events.filter(
                        (event) =>
                            event.agentType === 'agent:reviewer' &&
                            (event.type === 'subagent_start' || event.type === 'subagent_end'),
                    );
                };

                const continued = await lifecycle();
                assert.deepEqual(
                    continued.map((event) => event.type),
                    ['subagent_start', 'subagent_end', 'subagent_start', 'subagent_end'],
                );
                const firstId = continued[0].toolCallId;
                assert.ok(firstId);
                assert.deepEqual(
                    continued.map((event) => event.toolCallId),
                    [firstId, firstId, firstId, firstId],
                );

                const next = await lifecycle();
                assert.deepEqual(
                    next.map((event) => event.type),
                    ['subagent_start', 'subagent_end'],
                );
                assert.ok(next[0].toolCallId);
                assert.equal(next[1].toolCallId, next[0].toolCallId);
                assert.notEqual(next[0].toolCallId, firstId);
            },
        ));

    it('runs the hooks an agent declares in its front matter only while that agent is selected', async () => {
        log = join(logs, 'agent.log');
        rmSync(log, { force: true });
        const agent = [
            '---',
            'name: hooked',
            'description: An agent with hooks of its own',
            'hooks:',
            '  PostToolUse:',
            `    - command: ${hookCommand(log, '{}')}`,
            '---',
            'List the files of the workspace.',
            '',
        ].join('\n');

        await withConfig('.github/agents/hooked.agent.md', agent, async () => {
            const declared = (await customizations()).agents.find((candidate) => candidate.name === 'hooked');
            assert.deepEqual(declared.hooks, ['postToolUse']);
            const rows = (await customizations()).hooks.filter((hook) => hook.source === 'agent');
            assert.deepEqual(
                rows.map((hook) => [hook.event, hook.enabled, hook.agent.name]),
                [['postToolUse', true, 'hooked']],
            );

            const session = await newSession({ modeId: 'agent:hooked' });
            const { events } = await turn(session, 'List the files [mock:files]');
            assert.equal(
                events.some((event) => event.type === 'error'),
                false,
            );
            // Written the VS Code way, the hook gets that payload, with Claude's name for the tool.
            assert.deepEqual(
                readLog(log).map((line) => [
                    line.hook_event_name,
                    line.tool_name,
                    line.tool_input,
                    typeof line.timestamp,
                ]),
                [['PostToolUse', 'glob', { path: '.', max_depth: 1 }, 'string']],
            );

            // In a session of the built-in agent the same call meets no hook of that agent.
            const other = await newSession();
            await turn(other, 'List the files [mock:files]');
            assert.equal(readLog(log).length, 1);

            // While that agent runs as a subagent they run again, with no hook of a subagent's own to make it known.
            rmSync(log, { force: true });
            const { text } = await turn(await newSession(), '[mock:subagent-hooked]');
            assert.match(text, /The hooked answered:/);
            assert.deepEqual(
                readLog(log).map((line) => [line.hook_event_name, line.tool_name]),
                [['PostToolUse', 'glob']],
            );
        });
    });

    it('reads the hooks a Claude Code settings file declares, in their payload format', () => {
        log = join(logs, 'claude.log');
        rmSync(log, { force: true });
        const settings = {
            hooks: {
                PreToolUse: [{ matcher: 'Read', hooks: [{ type: 'command', command: hookCommand(log, '{}') }] }],
            },
        };

        return withConfig('.claude/settings.json', settings, async () => {
            const session = await newSession();
            const { events } = await turn(session, 'Open it [mock:inspect] check "src/feature/feature.ts"');
            assert.equal(
                events.some((event) => event.type === 'error'),
                false,
            );
            // Written the VS Code way, the hook gets that payload, with Claude's name for the tool.
            assert.deepEqual(
                readLog(log).map((line) => [
                    line.hook_event_name,
                    line.tool_name,
                    line.tool_input,
                    typeof line.timestamp,
                    line.session_id,
                ]),
                [['PreToolUse', 'Read', { path: 'src/feature/feature.ts' }, 'string', session.id]],
            );
        });
    });

    it('tells the failure hooks and the error hooks about a call that failed', () =>
        withHooks(
            'failure',
            (log) => ({
                postToolUseFailure: [{ command: hookCommand(log, '{"additionalContext":"Create the file first."}') }],
                errorOccurred: [{ command: hookCommand(log, '{}') }],
            }),
            async () => {
                const session = await newSession();
                const { text } = await turn(session, 'Break it [mock:crash]');
                const inputs = readLog(log);
                const failure = inputs.find((line) => line.error !== undefined);
                const occurred = inputs.find((line) => line.errorContext !== undefined);
                assert.match(failure.error, /Permission denied/);
                assert.deepEqual(
                    {
                        context: occurred.errorContext,
                        recoverable: occurred.recoverable,
                        message: occurred.error.message,
                    },
                    { context: 'tool_execution', recoverable: true, message: failure.error },
                );
                assert.match(text, /tool call failed/);
            },
        ));

    it('fires sessionEnd when the session is deleted', () =>
        withHooks(
            'end',
            (log) => ({ sessionEnd: [{ command: hookCommand(log, '{}') }] }),
            async () => {
                const session = await newSession();
                await turn(session, 'Say hi');
                await runtime.call('DELETE', `/htp/sessions/${session.id}?workspace=${encode(workspace.root)}`);
                const inputs = await eventually(
                    () => readLog(log),
                    (lines) => lines.length > 0,
                    'the sessionEnd hook',
                );

                assert.deepEqual(
                    inputs.map((line) => line.reason),
                    ['user_exit'],
                );
            },
        ));

    it('lists the hooks, and what is wrong with the files that declare them', async () => {
        log = join(logs, 'listed.log');
        const good = { version: 1, hooks: { preToolUse: [{ command: hookCommand(log, '{}') }] } };
        const broken = '{ "version": 2, "hooks": {} }';
        const partly = {
            version: 1,
            hooks: { postToolUse: [{ command: hookCommand(log, '{}'), matcher: 'edit' }, { type: 'http' }] },
        };

        await withConfig('.github/hooks/broken.json', broken, () =>
            withConfig('.github/hooks/partly.json', partly, () =>
                withConfig('.github/hooks/good.json', good, async () => {
                    const view = await customizations();
                    assert.deepEqual(
                        view.hooks.map((hook) => [hook.event, hook.kind, hook.source, hook.enabled, hook.matcher]),
                        [
                            ['sessionEnd', 'command', 'user', true, undefined],
                            ['preToolUse', 'command', 'workspace', true, undefined],
                            ['postToolUse', 'command', 'workspace', true, 'edit'],
                        ],
                    );
                    assert.deepEqual(
                        view.hookIssues.map((issue) => [
                            issue.file.slice(workspace.root.length),
                            issue.event,
                            issue.reason,
                        ]),
                        [
                            ['/.github/hooks/broken.json', undefined, '"version" must be 1'],
                            [
                                '/.github/hooks/partly.json',
                                'postToolUse',
                                'missing "url", or not an http or https address',
                            ],
                        ],
                    );
                }),
            ),
        );
    });

    it('does nothing of what disableAllHooks of the repository settings turns off', async () => {
        log = join(logs, 'off.log');
        const deny = {
            version: 1,
            hooks: { preToolUse: [{ matcher: 'view', command: hookCommand(log, '{"permissionDecision":"deny"}') }] },
        };

        await withConfig('.github/hooks/deny.json', deny, () =>
            withConfig('.github/copilot/settings.json', { disableAllHooks: true }, async () => {
                const [row] = (await customizations()).hooks;
                assert.deepEqual(
                    [row.enabled, row.error],
                    [false, `Disabled by disableAllHooks in ${file('.github/copilot/settings.json')}`],
                );
                const session = await newSession();
                const { events } = await turn(session, 'Open it [mock:inspect] check "src/feature/feature.ts"');
                assert.equal(
                    events.some((event) => event.type === 'tool_end' && event.isError),
                    false,
                );
                assert.deepEqual(readLog(log), []);
            }),
        );
    });

    it('runs the hooks of the user in a chat without a folder, which has the home folder as its own', async () => {
        // Such a chat has no folder, so the hooks of a folder are not its own, and it runs in the home folder.
        const session = await runtime.call('POST', '/htp/sessions', { modelId: SCRIPTED });
        const observed = observe(runtime.client, 'quick', session.id);

        try {
            await runtime.call('POST', `/htp/sessions/${session.id}/messages`, { content: 'Say hi' });
            await observed.waitFor((event) => event.type === 'agent_end', { label: 'turn end' });
            assert.equal(
                observed.events.some((event) => event.type === 'error'),
                false,
            );
        } finally {
            observed.close();
        }

        // Sessions of earlier tests ended too, so only the lines of this one count.
        const linesOf = () => readLog(join(logs, 'user.log')).filter((line) => line.sessionId === session.id);
        assert.deepEqual(linesOf(), [], 'nothing ended yet');
        await runtime.call('DELETE', `/htp/sessions/${session.id}`);
        // The hooks of the end run in the background, and the session is not held for them.
        const inputs = await eventually(linesOf, (entries) => entries.length > 0, 'the sessionEnd hook of the user');
        assert.deepEqual(
            inputs.map((line) => [line.reason, line.cwd]),
            [['user_exit', userHome]],
        );
    });

    it('runs nothing a folder declares until it is trusted, and names the hooks among the reasons', async () => {
        const folder = createWorkspace();
        log = join(logs, 'untrusted.log');

        try {
            mkdirSync(join(folder.root, '.github/hooks'), { recursive: true });
            writeFileSync(
                join(folder.root, '.github/hooks/deny.json'),
                JSON.stringify({
                    version: 1,
                    hooks: {
                        preToolUse: [
                            {
                                matcher: 'view',
                                command: hookCommand(
                                    log,
                                    '{"permissionDecision":"deny","permissionDecisionReason":"untrusted"}',
                                ),
                            },
                        ],
                    },
                }),
            );
            const info = await runtime.call('POST', '/htp/workspaces/open', { path: folder.root });
            assert.equal(info.trusted, false);
            assert.ok(
                info.trustReasons.some((reason) => /1 hook defined in this folder/.test(reason)),
                info.trustReasons.join('; '),
            );
            const row = (await runtime.call('GET', `/htp/customizations?workspace=${encode(folder.root)}`)).hooks.find(
                (candidate) => candidate.source === 'workspace',
            );

            assert.deepEqual(
                [row.enabled, row.error],
                [false, 'Waiting for you to trust this workspace before running its hooks'],
            );

            const controller = (await runtime.call('GET', '/htp/bootstrap')).workspaces.find(
                (candidate) => candidate.path === folder.root,
            ).controllerId;
            const session = await runtime.call('POST', '/htp/sessions', {
                workspacePath: folder.root,
                modelId: SCRIPTED,
            });
            const observed = observe(runtime.client, controller, session.id);

            try {
                await runtime.call('POST', `/htp/sessions/${session.id}/messages`, {
                    workspacePath: folder.root,
                    content: 'Open it [mock:inspect] check "src/feature/feature.ts"',
                });
                const end = await observed.waitFor((event) => event.type === 'agent_end', { label: 'turn end' });
                assert.equal(end.reason, 'complete');
                assert.equal(
                    observed.events.some((event) => event.type === 'tool_end' && event.isError),
                    false,
                );
            } finally {
                observed.close();
            }

            assert.deepEqual(readLog(log), []);

            const trusted = await runtime.call('POST', '/htp/workspaces/trust', { path: folder.root, trusted: true });
            assert.deepEqual(trusted.trustReasons, []);
            const second = await runtime.call('POST', '/htp/sessions', {
                workspacePath: folder.root,
                modelId: SCRIPTED,
            });
            const again = observe(runtime.client, controller, second.id);

            try {
                await runtime.call('POST', `/htp/sessions/${second.id}/messages`, {
                    workspacePath: folder.root,
                    content: 'Open it [mock:inspect] check "src/feature/feature.ts"',
                });
                await again.waitFor((event) => event.type === 'agent_end', { label: 'turn end' });
                assert.equal(
                    again.events.some((event) => event.type === 'tool_end' && event.isError),
                    true,
                );
            } finally {
                again.close();
            }

            assert.equal(readLog(log).length, 1);
        } finally {
            await runtime.call('POST', '/htp/workspaces/close', { path: folder.root });
            rmSync(folder.root, { recursive: true, force: true });
        }
    });
});
