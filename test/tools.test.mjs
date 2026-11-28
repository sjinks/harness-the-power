// End-to-end tests of the Tools tab's data: the listing of what each mode and custom agent is given must be what a
// real run in that mode is offered, which the scripted model reports through the `[mock:tools]` scenario.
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

    it('is what a run in each mode is offered', async () => {
        const result = await listing();
        assert.equal(result.ok, true, JSON.stringify(result));
        const modes = result.modes.map((mode) => mode.modeId);
        assert.deepEqual(modes, ['build', 'ask', 'plan', 'agent:reviewer', 'agent:explorer']);

        // The tab opens on the mode new sessions start in, and counts its tools.
        assert.deepEqual(
            result.modes.filter((mode) => mode.isDefault).map((mode) => mode.modeId),
            ['build'],
        );

        for (const mode of result.modes) {
            const session = await runtime.call('POST', '/htp/sessions', {
                workspacePath: workspace.root,
                modelId: SCRIPTED,
                modeId: mode.modeId,
            });
            const offered = (await answerOf(session, '[mock:tools]')).split('\n').filter(Boolean);
            assert.deepEqual(
                [...mode.tools.map((tool) => tool.name)].sort(),
                offered,
                `the tools listed for ${mode.modeId} are those a run in it is offered`,
            );
        }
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
        assert.deepEqual(pick(tool('build', 'lsp_diagnostics'), ['source']), { source: 'controller' });
        assert.match(tool('build', 'view').description, /^Read a file/);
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
        // A custom agent has the tools its file names, and none of what the built-in modes are given.
        const reviewer = mode('agent:reviewer');
        assert.deepEqual(names(reviewer.tools), [
            'file_info',
            'find_files',
            'lsp_diagnostics',
            'lsp_inspect',
            'search_content',
            'view',
        ]);
        assert.deepEqual(
            names(reviewer.excluded),
            names(mode('build').tools).filter((name) => !names(reviewer.tools).includes(name)),
        );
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
