// Compare the Tools tab's mode inventory with the tools a real run receives, as reported by `[mock:tools]`.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspace } from './helpers/fixture.mjs';
import { observe, startRuntime } from './helpers/runtime.mjs';

const SCRIPTED = 'mock/scripted';
const encode = encodeURIComponent;

describe('the tools of the modes', () => {
    let runtime;
    let workspace;
    let controllerId;
    let userHome;

    const sessionClient = (sessionId) => runtime.client.getAgentController(controllerId).session(sessionId);
    const listing = async () =>
        (await runtime.call('GET', `/htp/customizations?workspace=${encode(workspace.root)}`)).toolListing;
    const sessions = async () => runtime.call('GET', `/htp/sessions?workspace=${encode(workspace.root)}`);

    before(async () => {
        userHome = mkdtempSync(join(tmpdir(), 'htp-test-home-'));
        // The machine's own Copilot and user configuration must not leak into the test.
        workspace = createWorkspace();
        runtime = await startRuntime({ env: { HOME: userHome, COPILOT_HOME: join(userHome, '.copilot') } });
        await runtime.call('POST', '/htp/workspaces/open', { path: workspace.root, trusted: true });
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
            if (dir) {
                rmSync(dir, { recursive: true, force: true });
            }
        }
    });

    /** Sends one message and resolves with the assistant's text once the turn has ended. */
    async function answerOf(session, content) {
        const observed = observe(runtime.client, controllerId, session.id);

        try {
            await runtime.call('POST', `/htp/sessions/${session.id}/messages`, {
                workspacePath: workspace.root,
                content,
            });
            await observed.waitFor((event) => event.type === 'agent_end', { label: 'turn end' });
            assert.deepEqual(
                observed.events.filter((event) => event.type === 'error'),
                [],
            );
        } finally {
            observed.close();
        }

        const page = await sessionClient(session.id).listMessages(session.id);

        return (Array.isArray(page) ? page : page.messages)
            .filter((message) => message.role === 'assistant')
            .flatMap((message) => (message.content.parts ?? []).map((part) => part.text ?? ''))
            .join('\n');
    }

    it('offers agent-directed memory and limits Ask, Plan, and custom read modes to reading', async () => {
        const session = (modeId) =>
            runtime.call('POST', '/htp/sessions', { workspacePath: workspace.root, modelId: SCRIPTED, modeId });

        assert.match(
            await answerOf(await session('build'), 'Our established review style is Amber orchard. [mock:memory-save]'),
            /Amber orchard/,
        );
        const prompt =
            '[mock:prompt-count] "Use `read_memory` on your own" "Use `update_memory` on your own" "Amber orchard"';
        const agentPrompt = await answerOf(await session('build'), prompt);
        assert.match(agentPrompt, /"Use `read_memory` on your own": 1/);
        assert.match(agentPrompt, /"Use `update_memory` on your own": 1/);
        assert.match(agentPrompt, /"Amber orchard": 0/);
        assert.deepEqual(JSON.parse(await answerOf(await session('ask'), '[mock:memory-read]')), {
            notes: { 'review-style': 'Amber orchard' },
        });
        assert.deepEqual(JSON.parse(await answerOf(await session('agent:reviewer'), '[mock:memory-read]')), {
            notes: { 'review-style': 'Amber orchard' },
        });

        for (const mode of ['ask', 'plan', 'agent:reviewer']) {
            const offered = (await answerOf(await session(mode), '[mock:tools]')).split('\n');
            assert.ok(offered.includes('read_memory'));
            assert.ok(!offered.includes('update_memory'));
            const readOnlyPrompt = await answerOf(await session(mode), prompt);
            assert.match(readOnlyPrompt, /"Use `read_memory` on your own": 1/, mode);
            assert.match(readOnlyPrompt, /"Use `update_memory` on your own": 0/, mode);
        }
    });

    it('lists mode tools and matches what runs without a goal are offered', async () => {
        const result = await listing();
        assert.equal(result.ok, true, JSON.stringify(result));
        const modes = result.modes.map((mode) => mode.modeId);
        // The built-in modes come first, in the controller's order; then every custom agent there is a file for.
        assert.deepEqual(modes.slice(0, 4), ['build', 'ask', 'plan', 'review']);
        assert.deepEqual([...modes.slice(4)].sort(), [
            'agent-router',
            'agent:bare',
            'agent:chain-a',
            'agent:chain-b',
            'agent:delegator',
            'agent:explorer',
            'agent:ghost',
            'agent:picky',
            'agent:reviewer',
            'agent:seeker',
        ]);

        // The tab opens on the mode new sessions start in, and counts its tools.
        assert.deepEqual(
            result.modes.filter((mode) => mode.isDefault).map((mode) => mode.modeId),
            ['build'],
        );
        assert.deepEqual(
            result.modes
                .filter((mode) => mode.tools.some((tool) => tool.name === 'task_checkpoint'))
                .map((mode) => mode.modeId)
                .sort(),
            ['agent:picky', 'build', 'plan'],
            'only modes that allow task_checkpoint list it in their inventory',
        );

        for (const mode of result.modes) {
            if (mode.modeId === 'agent-router') {
                assert.equal(mode.routingOnly, true);
                assert.deepEqual(mode.tools, []);
                assert.deepEqual(mode.excluded, []);
                continue;
            }

            const session = await runtime.call('POST', '/htp/sessions', {
                workspacePath: workspace.root,
                modelId: SCRIPTED,
                modeId: mode.modeId,
            });
            const offered = (await answerOf(session, '[mock:tools]')).split('\n').filter(Boolean);
            assert.deepEqual(
                offered,
                mode.tools
                    .map((tool) => tool.name)
                    .filter((name) => name !== 'task_checkpoint')
                    .sort(),
                `a run without a goal in ${mode.modeId} is offered its mode tools except task_checkpoint`,
            );
        }
    });

    it('offers reading, clarification and shell tools to the model in Review mode', async () => {
        const session = await runtime.call('POST', '/htp/sessions', {
            workspacePath: workspace.root,
            modelId: SCRIPTED,
            modeId: 'review',
        });
        const offered = (await answerOf(session, '[mock:tools]')).split('\n').filter(Boolean).sort();
        assert.deepEqual(offered, [
            'ask_user',
            'execute_command',
            'file_info',
            'find_files',
            'get_process_output',
            'kill_process',
            'lsp_diagnostics',
            'lsp_inspect',
            'read_external_file',
            'search_content',
            'skill',
            'skill_read',
            'skill_search',
            'view',
        ]);
    });

    it('gives an agent with an empty tool list no tool at all', async () => {
        const { modes } = await listing();
        const bare = modes.find((mode) => mode.modeId === 'agent:bare');
        assert.deepEqual(bare.tools, []);
        // The tools are not gone from the world: the mode just has none of them.
        assert.ok(bare.excluded.length > 0);
        const session = await runtime.call('POST', '/htp/sessions', {
            workspacePath: workspace.root,
            modelId: SCRIPTED,
            modeId: 'agent:bare',
        });

        assert.deepEqual((await answerOf(session, '[mock:tools]')).split('\n').filter(Boolean), []);
    });

    it('says where a tool comes from, how permissions treat it, and whether it has a rule of its own', async () => {
        const { modes } = await listing();
        const tool = (modeId, name) =>
            modes.find((mode) => mode.modeId === modeId).tools.find((candidate) => candidate.name === name);

        assert.deepEqual(pick(tool('build', 'view'), ['source', 'category', 'needsApproval']), {
            source: 'workspace',
            category: 'read',
            needsApproval: false,
        });
        assert.deepEqual(pick(tool('build', 'execute_command'), ['source', 'category']), {
            source: 'workspace',
            category: 'execute',
        });
        assert.deepEqual(pick(tool('build', 'localServer_hello'), ['source', 'category']), {
            source: 'mcp',
            category: 'mcp',
        });
        assert.deepEqual(pick(tool('build', 'skill'), ['source', 'category']), {
            source: 'skill',
            category: 'read',
        });
        assert.deepEqual(pick(tool('build', 'ask_user'), ['source', 'category']), {
            source: 'controller',
            category: 'other',
        });
        assert.deepEqual(pick(tool('build', 'recall'), ['source', 'category', 'needsApproval']), {
            source: 'controller',
            category: 'read',
            needsApproval: false,
        });
        assert.deepEqual(pick(tool('build', 'lsp_diagnostics'), ['source']), { source: 'controller' });

        for (const [name, native] of [
            ['read_external_file', 'view'],
            ['write_external_file', 'write_file'],
            ['edit_external_file', 'edit_file'],
        ]) {
            assert.deepEqual(pick(tool('build', name), ['source', 'needsApproval']), {
                source: 'controller',
                needsApproval: true,
            });
            assert.match(
                tool('build', name).description,
                new RegExp(`use \`${native}\` with a workspace-relative path`, 'u'),
            );
        }

        const session = await runtime.call('POST', '/htp/sessions', {
            workspacePath: workspace.root,
            modelId: SCRIPTED,
            modeId: 'build',
        });
        const prompt = await answerOf(
            session,
            '[mock:prompt-count] "Use workspace-relative paths even when you receive an absolute workspace path" "These tools access the host, not the selected sandbox"',
        );

        assert.match(prompt, /"Use workspace-relative paths even when you receive an absolute workspace path": 1/u);
        assert.match(prompt, /"These tools access the host, not the selected sandbox": 1/u);

        assert.match(tool('build', 'view').description, /^Read a file/);
        assert.match(tool('build', 'task_checkpoint').description, /Available only while .* has an active goal/);
    });

    it('names the tools a mode leaves out, and why', async () => {
        const { modes } = await listing();
        const mode = (modeId) => modes.find((candidate) => candidate.modeId === modeId);
        const names = (tools) => tools.map((tool) => tool.name).sort();

        // Agent mode is given everything there is.
        assert.deepEqual(names(mode('build').excluded), []);
        // Ask mode reads only: nothing that changes the folder or runs a command, and no plan or subagent.
        assert.deepEqual(
            mode('ask')
                .tools.filter((tool) => ['edit', 'execute'].includes(tool.category))
                .map((tool) => tool.name),
            [],
        );
        assert.ok(mode('ask').excluded.length > 0);

        for (const tool of mode('ask').excluded) {
            assert.ok(
                mode('build').tools.some((candidate) => candidate.name === tool.name),
                `${tool.name} is left out, not unknown`,
            );
        }

        assert.ok(mode('ask').excluded.some((tool) => tool.name === 'write_file'));
        assert.ok(mode('ask').excluded.some((tool) => tool.name === 'execute_command'));
        // Plan mode keeps the plan file, the plan and the task list, and leaves out the rest of the writing.
        assert.deepEqual(
            ['write_plan', 'submit_plan', 'task_write'].filter((name) =>
                mode('plan').tools.some((t) => t.name === name),
            ),
            ['write_plan', 'submit_plan', 'task_write'],
        );
        assert.ok(mode('plan').excluded.some((tool) => tool.name === 'write_file'));
        assert.ok(mode('plan').excluded.some((tool) => tool.name === 'subagent'));

        for (const id of ['ask', 'plan']) {
            assert.ok(names(mode(id).tools).includes('read_external_file'));
            assert.ok(names(mode(id).excluded).includes('write_external_file'));
            assert.ok(names(mode(id).excluded).includes('edit_external_file'));
        }

        // A custom agent has the tools its file names, and none of what the built-in modes are given.
        const reviewer = mode('agent:reviewer');
        assert.deepEqual(names(reviewer.tools), [
            'file_info',
            'find_files',
            'lsp_diagnostics',
            'lsp_inspect',
            'read_external_file',
            'read_memory',
            'recall',
            'search_content',
            'view',
        ]);
        assert.deepEqual(
            names(reviewer.excluded),
            names(mode('build').tools).filter((name) => !names(reviewer.tools).includes(name)),
        );
        // An agent whose file lists no tools has them all but those it takes away: here the editing ones and the
        // agent tool, so it keeps the commands and loses the agent tool.
        const picky = names(mode('agent:picky').tools);
        assert.ok(picky.includes('view') && picky.includes('execute_command'), picky.join(' '));
        assert.deepEqual(
            ['edit_file', 'write_file', 'edit_external_file', 'write_external_file', 'apply_patch', 'subagent'].filter(
                (name) => picky.includes(name),
            ),
            [],
        );
    });

    it('says on the agent tool which agents a custom agent may start', async () => {
        const { modes } = await listing();
        const agentTool = (modeId) =>
            modes.find((mode) => mode.modeId === modeId).tools.find((tool) => tool.name === 'subagent');
        const names = (tools) => tools.map((tool) => tool.name).sort();

        // The delegator's file lists the reviewer alone, so its tool says so and offers nothing of Mastra's own,
        // which starts any agent and may fork the conversation.
        const delegator = agentTool('agent:delegator');
        assert.match(delegator.description, /allows it to start Reviewer only\.$/);
        assert.doesNotMatch(delegator.description, /fork/);
        assert.deepEqual(names(modes.find((mode) => mode.modeId === 'agent:delegator').tools), [
            'file_info',
            'find_files',
            'list_subagent_models',
            'lsp_diagnostics',
            'lsp_inspect',
            'read_external_file',
            'read_memory',
            'recall',
            'search_content',
            'subagent',
            'view',
        ]);

        // An agent whose file does not list them may start any, with Mastra's tool.
        assert.match(agentTool('build').description, /^Delegate a focused task to a specialized subagent\./);
        // One whose file does not name the agent tool has none. So has one whose list names no agent there is: the
        // list is what allows the tool, and Mastra's own would start any agent.
        assert.equal(agentTool('agent:reviewer'), undefined);
        assert.equal(agentTool('agent:ghost'), undefined);
    });

    it('stores nothing, and is asked for again once the configuration changes', async () => {
        const before = (await sessions()).length;
        const first = await listing();
        const after = (await sessions()).length;
        assert.equal(after, before, 'listing the tools creates no session');
        assert.deepEqual(await listing(), first, 'asked for again, the listing is the same');

        // A hook changes what the controller is built with, and with it the tools it is given.
        const hooks = join(workspace.root, '.github', 'hooks');
        const file = join(hooks, 'tools-test.json');
        const { mkdirSync, rmSync: remove, writeFileSync } = await import('node:fs');
        mkdirSync(hooks, { recursive: true });
        writeFileSync(
            file,
            JSON.stringify({
                version: 1,
                hooks: { preToolUse: [{ matcher: 'view', command: 'true' }] },
            }),
        );

        try {
            await runtime.call('POST', '/htp/workspaces/refresh', { path: workspace.root });
            const second = await listing();
            assert.deepEqual(second, first, 'the hook changes nothing about which tools there are');
        } finally {
            remove(file, { force: true });
            await runtime.call('POST', '/htp/workspaces/refresh', { path: workspace.root });
        }
    });

    it('says so when no model is configured, and lists again once there is one', async () => {
        // The listing is asked of the agent, and assembling tools needs a model. Without one the tab says so
        // rather than show nothing without a word.
        const models = await runtime.call('GET', `/htp/models?workspace=${encode(workspace.root)}`);
        assert.ok(models.models.length > 0);
        assert.equal((await listing()).ok, true);
    });
});

function pick(value, keys) {
    return Object.fromEntries(keys.map((key) => [key, value[key]]));
}
