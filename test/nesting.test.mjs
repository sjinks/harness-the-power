// End-to-end tests of an agent starting another agent: which agents get the agent tool, which agents their front
// matter lets them start, and how deep the nesting may go. The scripted model reports the tools a run is offered.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspace } from './helpers/fixture.mjs';
import { observe, startRuntime } from './helpers/runtime.mjs';

const SCRIPTED = 'mock/scripted';

describe('an agent starting other agents', () => {
    let runtime;
    let workspace;
    let controllerId;
    let userHome;

    before(async () => {
        userHome = mkdtempSync(join(tmpdir(), 'htp-test-home-'));
        workspace = createWorkspace();

        for (const name of ['user-test-skill', 'disabled-test-skill', 'audit']) {
            const skillDir = join(userHome, '.agents', 'skills', name);
            mkdirSync(skillDir, { recursive: true });
            writeFileSync(
                join(skillDir, 'SKILL.md'),
                `---\nname: ${name}\ndescription: User fixture skill\n---\n\nUse personal fixture instructions.\n`,
            );
        }

        runtime = await startRuntime({ env: { HOME: userHome, COPILOT_HOME: join(userHome, '.copilot') } });
        await runtime.call('POST', '/htp/workspaces/open', { path: workspace.root, trusted: true });
        const query = new URLSearchParams({ workspace: workspace.root });
        const { skills } = await runtime.call('GET', `/htp/customizations?${query}`);
        const { toggleId } = skills.find(({ name }) => name === 'disabled-test-skill');
        await runtime.call('PUT', `/htp/customizations/enabled?${query}`, { id: toggleId, enabled: false });
        controllerId = (await runtime.call('GET', '/htp/bootstrap')).workspaces.find(
            (candidate) => candidate.path === workspace.root,
        ).controllerId;
    });

    after(async () => {
        if (runtime) {
            const log = await runtime.stop();

            if (process.env.HTP_TEST_LOG) {
                console.log(log);
            }
        }

        for (const dir of [workspace?.root, userHome]) {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    const newSession = (extra = {}) =>
        runtime.call('POST', '/htp/sessions', { workspacePath: workspace.root, modelId: SCRIPTED, ...extra });

    /** Sends one message and resolves with the assistant's text once the turn has ended. `events` collects the turn's. */
    async function answerOf(session, content, events = []) {
        const controller = session.workspacePath ? controllerId : 'quick';
        const observed = observe(runtime.client, controller, session.id);

        try {
            await runtime.call('POST', `/htp/sessions/${session.id}/messages`, {
                workspacePath: session.workspacePath,
                content,
            });
            const event = await observed.waitFor(
                (candidate) => candidate.type === 'agent_end' || candidate.type === 'error',
                { label: 'turn end' },
            );

            assert.notEqual(event.type, 'error', `the turn failed: ${JSON.stringify(event.error)}`);
        } finally {
            events.push(...observed.events);
            observed.close();
        }

        const page = await runtime.client.getAgentController(controller).session(session.id).listMessages(session.id);

        return (Array.isArray(page) ? page : page.messages)
            .filter((message) => message.role === 'assistant')
            .flatMap((message) => (message.content.parts ?? []).map((part) => part.text ?? ''))
            .join('\n');
    }

    /** The tools a run was offered, as its `[mock:tools]` answer names them: one per line, each a bare name. */
    const offeredIn = (text) =>
        text
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => /^[\w-]+$/.test(line));

    it('gives the main agent guidance for single delegation, parallel calls, and Explorer routing', async () => {
        const guidance = await answerOf(
            await newSession(),
            '[mock:prompt] "One subagent is enough for one useful task." "same model step" ' +
                '"Handle symbol lookups and reads of a few known files directly." "Only use subagents when you will spawn"',
        );

        assert.match(guidance, /"One subagent is enough for one useful task\.": present/);
        assert.match(guidance, /"same model step": present/);
        assert.match(guidance, /"Handle symbol lookups and reads of a few known files directly\.": present/);
        assert.match(guidance, /"Only use subagents when you will spawn": absent/);
    });

    it('lets the default agent delegate to Explorer without any custom agents', async () => {
        const events = [];
        const answer = await answerOf(await newSession({ workspacePath: undefined }), '[mock:builtin-explore]', events);
        assert.match(answer, /Explorer returned:/);
        assert.equal(
            events.filter((event) => event.type === 'subagent_start' && event.agentType === 'explore').length,
            1,
        );
        assert.equal(
            events.find((event) => event.type === 'subagent_end' && event.agentType === 'explore')?.isError,
            false,
        );
    });

    it('keeps Explorer read-only even if the parent asks it to fork', async () => {
        const events = [];
        const offered = offeredIn(await answerOf(await newSession(), '[mock:builtin-explore-fork]', events));
        assert.equal(
            events.find((event) => event.type === 'subagent_start' && event.agentType === 'explore')?.forked,
            false,
        );
        assert.ok(offered.includes('view'));
        assert.ok(offered.includes('search_content'));

        for (const name of ['write_file', 'execute_command', 'subagent']) {
            assert.ok(!offered.includes(name), `Explorer should not receive ${name}: ${offered.join(' ')}`);
        }
    });

    it('keeps Generic in a fresh context and gives it only preapproved workspace tools', async () => {
        const events = [];
        const manual = offeredIn(
            await answerOf(await newSession({ permissions: 'manual' }), '[mock:generic-tools]', events),
        );

        assert.equal(
            events.find((event) => event.type === 'subagent_start' && event.agentType === 'generic')?.forked,
            false,
        );
        assert.ok(manual.includes('write_file'));
        assert.ok(!manual.includes('execute_command'));

        const allowed = offeredIn(
            await answerOf(await newSession({ permissions: 'allow-all' }), '[mock:generic-tools]'),
        );

        assert.ok(allowed.includes('execute_command'));
        const attempted = await answerOf(await newSession({ permissions: 'manual' }), '[mock:generic-command]');
        assert.doesNotMatch(attempted, /hello from the agent shell/);
        const authorized = await answerOf(await newSession({ permissions: 'allow-all' }), '[mock:generic-command]');
        assert.match(authorized, /hello from the agent shell/);
    });

    it('runs independent Generic calls in parallel and commits the delegated file edit', async () => {
        const events = [];
        await answerOf(await newSession({ permissions: 'manual' }), '[mock:generic-parallel]', events);
        const lifecycle = events.filter(
            (event) => event.agentType === 'generic' && ['subagent_start', 'subagent_end'].includes(event.type),
        );

        assert.deepEqual(
            lifecycle.map(({ type }) => type),
            ['subagent_start', 'subagent_start', 'subagent_end', 'subagent_end'],
        );
        assert.equal(new Set(lifecycle.slice(0, 2).map(({ toolCallId }) => toolCallId)).size, 2);
        assert.ok(lifecycle.slice(2).every(({ isError }) => isError === false));
        assert.match(readFileSync(join(workspace.root, 'mock-note.md'), 'utf8'), /^# Mock note\n/);
    });

    it('a delegated native view must find its parent marker before the delegated write', async () => {
        const notes = join(workspace.root, 'notes.txt');
        const delegated = join(workspace.root, 'delegated.txt');
        writeFileSync(notes, 'separate container marker');
        const events = [];

        try {
            await answerOf(await newSession({ permissions: 'manual' }), '[mock:generic-scratch-io] .', events);
            const completed = events.filter(
                (event) => event.type === 'subagent_tool_end' && event.agentType === 'generic',
            );

            assert.deepEqual(
                completed.map(({ subToolName, isError }) => [subToolName, isError]),
                [
                    ['view', false],
                    ['write_file', false],
                ],
            );
            assert.equal(readFileSync(delegated, 'utf8'), 'delegated scratch from separate container marker');
        } finally {
            rmSync(notes, { force: true });
            rmSync(delegated, { force: true });
        }
    });

    it('reports a fast tool as executed before a sibling subagent finishes', async () => {
        const events = [];
        const answer = await answerOf(
            await newSession({ permissions: 'allow-all' }),
            '[mock:parallel-tool-feedback]',
            events,
        );
        const started = events.findIndex((event) => event.type === 'subagent_start');
        const finished = events.findIndex((event) => event.type === 'subagent_end');
        const feedback = events.findIndex(
            (event) =>
                event.type === 'tool_update' &&
                event.toolCallId === 'call-fast-tool' &&
                event.partialResult === 'htp:tool-execution-finished',
        );
        const result = events.findIndex((event) => event.type === 'tool_end' && event.toolCallId === 'call-fast-tool');
        assert.notEqual(started, -1);
        assert.ok(feedback >= 0 && feedback < finished, 'execution feedback arrives while the subagent is unfinished');
        assert.ok(
            events
                .slice(feedback, finished)
                .some(
                    (event) =>
                        event.type === 'display_state_changed' &&
                        event.displayState.activeTools['call-fast-tool']?.partialResult ===
                            'htp:tool-execution-finished',
                ),
            'the live card receives the execution marker before the batch ends',
        );
        assert.ok(result > finished, 'the SDK still publishes the canonical result after the batch');
        assert.deepEqual(
            events
                .filter(
                    (event) => event.type === 'tool_update' && event.partialResult === 'htp:tool-execution-finished',
                )
                .map(({ toolCallId }) => toolCallId),
            ['call-fast-tool'],
        );
        assert.match(answer, /Delegated reply complete/);
    });

    it('does not publish parent execution feedback for tools inside a fork', async () => {
        const events = [];
        await answerOf(await newSession({ permissions: 'allow-all' }), '[mock:forked-tool-feedback]', events);
        assert.equal(events.find((event) => event.type === 'subagent_start')?.forked, true);
        assert.ok(events.some((event) => event.type === 'subagent_tool_end' && event.subToolName === 'find_files'));
        assert.ok(
            !events.some(
                (event) => event.type === 'tool_update' && event.partialResult === 'htp:tool-execution-finished',
            ),
        );
    });

    for (const policy of ['ask', 'deny']) {
        it(`keeps skill loading exempt from the read policy ${policy}`, async () => {
            const session = await newSession();
            await runtime.client
                .getAgentController(controllerId)
                .session(session.id)
                .setPermissionForCategory('read', policy);
            const events = [];
            const answer = await answerOf(session, '[mock:load-skill] user-test-skill', events);
            assert.match(answer, /Use personal fixture instructions\./);
            assert.ok(!events.some((event) => event.type === 'tool_approval_required'));
        });
    }

    it('lets Generic load a user skill through the skill tool in a workspace', async () => {
        const answer = await answerOf(await newSession(), '[mock:generic-skill] user-test-skill');
        assert.match(answer, /Use personal fixture instructions\./);
    });

    it('lets Generic load a user skill through the skill tool in Quick Chat', async () => {
        const answer = await answerOf(
            await newSession({ workspacePath: undefined }),
            '[mock:generic-skill] user-test-skill',
        );

        assert.match(answer, /Use personal fixture instructions\./);
    });

    it('prefers a workspace skill over a user skill of the same name in Generic', async () => {
        const answer = await answerOf(await newSession(), '[mock:generic-skill] audit');
        assert.match(answer, /Check the diff\./);
        assert.doesNotMatch(answer, /Use personal fixture instructions\./);
    });

    it('keeps disabled user skills unavailable in Generic', async () => {
        const answer = await answerOf(await newSession(), '[mock:generic-skill] disabled-test-skill');
        assert.match(answer, /Skill "disabled-test-skill" not found\./);
        assert.doesNotMatch(answer, /Use personal fixture instructions\./);
    });

    it('rejects an effort when the child model has no known reasoning settings', async () => {
        const events = [];
        const answer = await answerOf(await newSession(), '[mock:unsupported-effort]', events);
        assert.match(answer, /Reasoning settings are unknown for model mock\/scripted/);
        assert.ok(!events.some(({ type }) => type === 'subagent_start'));
    });

    it('gives the agent tool to a subagent whose file names it, and to no other', async () => {
        const delegator = offeredIn(await answerOf(await newSession(), '[mock:nesting]'));
        assert.ok(delegator.includes('subagent'), `the delegator is offered the agent tool: ${delegator.join(' ')}`);
        assert.ok(delegator.includes('view'), 'and the reading tools its file names');
        assert.ok(!delegator.includes('write_file'), 'but nothing its file leaves out');
        assert.ok(!delegator.includes('ask_user'), 'and no other built-in tool, which a subagent never gets');

        const reviewer = offeredIn(await answerOf(await newSession(), '[mock:reviewer-tools]'));
        assert.ok(reviewer.includes('view'), `the reviewer has its reading tools: ${reviewer.join(' ')}`);
        assert.ok(!reviewer.includes('subagent'), 'but no agent tool, which its file does not name');

        const bare = offeredIn(await answerOf(await newSession(), '[mock:bare]'));
        // The skill tools are the exception: Mastra gives them to every agent of a workspace that has skills, and
        // its subagent tool hides workspace tools only. They are the same at every depth.
        assert.deepEqual(
            bare,
            ['skill', 'skill_read', 'skill_search'],
            'and a subagent with an empty tool list has no other',
        );
    });

    it("takes away what a file's disallowedTools names, the agent tool among it", async () => {
        // The picky agent's file lists no tools, so it has them all but the editing ones and the agent tool.
        const picky = offeredIn(await answerOf(await newSession(), '[mock:picky-tools]'));

        for (const name of ['view', 'find_files', 'execute_command', 'search_content']) {
            assert.ok(picky.includes(name), `${name} is not taken away: ${picky.join(' ')}`);
        }

        for (const name of ['edit_file', 'write_file', 'delete_path', 'apply_patch', 'subagent']) {
            assert.ok(!picky.includes(name), `${name} is taken away: ${picky.join(' ')}`);
        }
    });

    it('lets a subagent start an agent on its list, two layers below the main agent', async () => {
        const session = await newSession();
        const events = [];
        const text = await answerOf(session, '[mock:nesting-run]', events);
        // The reviewer repeated the task it was given; the delegator passed the answer on.
        assert.equal(
            text.trim(),
            'The delegator answered: The reviewer answered: Task received: [mock:delegate] Review the change.',
        );
        const messages = await runtime.client
            .getAgentController(controllerId)
            .session(session.id)
            .listMessages(session.id);
        const delegation = messages
            .flatMap(({ content }) => content.parts)
            .find(({ type, toolInvocation }) => type === 'tool-invocation' && toolInvocation.toolName === 'subagent');
        const start = events.find((event) => event.type === 'subagent_start' && event.agentType === 'agent:delegator');
        assert.equal(start?.toolCallId, delegation.toolInvocation.toolCallId);
        const stats = delegation.toolInvocation.result.subagentUsage;
        assert.equal(stats.modelId, 'mock/scripted');
        assert.equal(stats.children[0].modelId, 'mock/alternate');
        assert.deepEqual(stats.usage, {
            promptTokens: 26,
            completionTokens: 40,
            cachedInputTokens: 0,
            totalTokens: 66,
        });
        assert.deepEqual(
            stats.children.map(({ usage }) => usage),
            [{ promptTokens: 26, completionTokens: 40, cachedInputTokens: 0, totalTokens: 66 }],
        );
    });

    it('reports step exhaustion when either caller requests a one-step review', async () => {
        for (const prompt of ['[mock:subagent-one-step]', '[mock:subagent-nested-one-step]']) {
            const events = [];
            await answerOf(await newSession(), prompt, events);
            const review = events.find(
                ({ type, agentType }) => type === 'subagent_end' && agentType === 'agent:reviewer',
            );

            assert.equal(review?.isError, true, prompt);
            assert.match(review.result, /reached its 1-step limit \(observed steps: 1\)/);
        }
    });

    it('uses the current session step limit as the default for custom agents', async () => {
        const { executionMaxSteps } = await runtime.call('GET', '/htp/settings');

        try {
            await runtime.call('PUT', '/htp/settings', { executionMaxSteps: 5 });
            const events = [];
            await answerOf(await newSession(), '[mock:subagent-long-review]', events);
            const review = events.find(
                ({ type, agentType }) => type === 'subagent_end' && agentType === 'agent:reviewer',
            );

            assert.equal(review?.isError, true);
            assert.match(review.result, /reached its 5-step limit \(observed steps: 5\)/);
        } finally {
            await runtime.call('PUT', '/htp/settings', { executionMaxSteps });
        }
    });

    it('preserves partial review text in the end event and tool result when the step limit is reached', async () => {
        const session = await newSession();
        const events = [];
        await answerOf(session, '[mock:subagent-partial-review]', events);
        const review = events.find(({ type, agentType }) => type === 'subagent_end' && agentType === 'agent:reviewer');
        const expected =
            'The subagent reached its 1-step limit (observed steps: 1).\n\nPartial output:\nI found a missing validation check.';

        assert.equal(review?.result, expected);

        const messages = await runtime.client
            .getAgentController(controllerId)
            .session(session.id)
            .listMessages(session.id);
        const invocation = messages
            .flatMap(({ content }) => content.parts)
            .find(({ toolInvocation }) => toolInvocation?.toolCallId === review.toolCallId)?.toolInvocation;

        assert.equal(invocation?.result?.content, expected);
    });

    it('lets a custom review finish beyond 40 steps within the session budget', async () => {
        const answer = await answerOf(await newSession(), '[mock:subagent-long-review]');
        assert.match(answer, /The long review finished\./);
    });

    it('keeps a nested call distinct from a historical call with the same model tool ID', async () => {
        const session = await newSession();
        await answerOf(session, '[mock:nested]');
        const messages = await runtime.client
            .getAgentController(controllerId)
            .session(session.id)
            .listMessages(session.id);
        const previousCall = messages
            .flatMap(({ content }) => content.parts)
            .find(({ type, toolInvocation }) => type === 'tool-invocation' && toolInvocation.toolName === 'subagent');

        assert.equal(previousCall.toolInvocation.toolCallId, 'call-nested');

        const events = [];
        await answerOf(session, '[mock:nesting-run]', events);
        const lifecycle = events.filter(
            ({ type, agentType }) =>
                agentType === 'agent:reviewer' && ['subagent_start', 'subagent_end'].includes(type),
        );

        assert.deepEqual(
            lifecycle.map(({ type }) => type),
            ['subagent_start', 'subagent_end'],
        );
        assert.notEqual(lifecycle[0].toolCallId, previousCall.toolInvocation.toolCallId);
        assert.equal(lifecycle[1].toolCallId, lifecycle[0].toolCallId);
    });

    it('refuses a subagent an agent that is not on its list', async () => {
        const text = await answerOf(await newSession(), '[mock:nesting-explorer]');
        assert.equal(
            text.trim(),
            'The delegator answered: The explorer answered: "agent:explorer" is not one of the agents this one may start: agent:reviewer.',
        );
    });

    it("keeps a session's agent to the agents on its list as well", async () => {
        const refusing = await answerOf(await newSession({ modeId: 'agent:delegator' }), '[mock:subagent-explorer]');
        assert.equal(
            refusing.trim(),
            'The explorer answered: "agent:explorer" is not one of the agents this one may start: agent:reviewer.',
        );

        const allowed = await answerOf(await newSession({ modeId: 'agent:delegator' }), '[mock:subagent]');
        assert.equal(allowed.trim(), 'The subagent answered: Task received: [mock:delegate] Review the change.');

        // The built-in agent may start the explorer, so it is the list that refuses it above.
        const open = await answerOf(await newSession(), '[mock:subagent-explorer]');
        assert.match(open.trim(), /^The explorer answered: The conversation context I received contains:/);
    });

    it('lets a delegation name the model the agent runs on, in place of the one its file names', async () => {
        const events = [];
        // The reviewer's file names the alternate model.
        const ranOn = () =>
            events
                .filter((event) => event.type === 'subagent_start' && event.agentType === 'agent:reviewer')
                .map((event) => event.modelId);

        // A delegation that names a model wins, as it does with Mastra's own tool.
        await answerOf(await newSession({ modeId: 'agent:delegator' }), '[mock:model-override]', events);
        assert.deepEqual(ranOn(), ['mock/scripted']);
        // One that names none leaves it to the file.
        events.length = 0;
        await answerOf(await newSession({ modeId: 'agent:delegator' }), '[mock:subagent]', events);
        assert.deepEqual(ranOn(), ['mock/alternate']);
        // The same from inside a subagent.
        events.length = 0;
        await answerOf(await newSession(), '[mock:nesting-model]', events);
        assert.deepEqual(ranOn(), ['mock/scripted']);

        // A model there is none of fails the subagent, and nothing else: the turn ends with what it was told.
        const failed = await answerOf(await newSession({ modeId: 'agent:delegator' }), '[mock:model-missing]');
        assert.match(failed, /The subagent answered: Subagent "Reviewer" failed:/);
    });

    it('lets the nesting run three subagent layers deep, and no further', { timeout: 60_000 }, async () => {
        const text = await answerOf(await newSession(), '[mock:chain-start]');
        // The two agents may start each other, so three runs follow: a, b, then a again. Each wrapped what it was
        // answered in a `layer:` line, and the third was given no agent tool, so it said so.
        assert.equal(text.trim(), 'The a answered: layer: layer: layer: The subagent tool is not offered to me.');
    });
});
