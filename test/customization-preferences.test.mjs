import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { MCP_SERVER_SOURCE } from './helpers/fixture.mjs';
import { MOCK_MODEL, observe, startRuntime } from './helpers/runtime.mjs';

function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), 'htp-customization-preferences-'));
    const data = join(root, 'profile');
    const project = join(root, 'project');
    mkdirSync(project);

    const write = (base, file, content) => {
        const path = join(base, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));

        return path;
    };
    let runtime;
    const restart = async () => {
        await runtime?.stop();
        runtime = await startRuntime({ env: { HOME: root, COPILOT_HOME: join(root, 'copilot'), HTP_DATA_DIR: data } });

        return runtime;
    };

    t.after(async () => {
        await runtime?.stop();
        rmSync(root, { recursive: true, force: true });
    });

    return { data, project, restart, write };
}

function customizations(runtime, workspace) {
    const suffix = workspace ? `?workspace=${encodeURIComponent(workspace)}` : '';

    return {
        view: () => runtime.call('GET', `/htp/customizations${suffix}`),
        set: (item, enabled) =>
            runtime.call(
                'PUT',
                `/htp/customizations/enabled${suffix}`,
                {
                    id: item.toggleId,
                    enabled,
                },
                { raw: true },
            ),
    };
}

async function turn(runtime, workspace, controllerId, threadId, content) {
    const observed = observe(runtime.client, controllerId, threadId);

    try {
        const sent = await runtime.call(
            'POST',
            `/htp/sessions/${threadId}/messages`,
            { workspacePath: workspace, content },
            { raw: true },
        );

        assert.equal(sent.status, 200, JSON.stringify(sent.body));
        const end = await observed.waitFor((event) => event.type === 'agent_end' || event.type === 'error');
        assert.equal(end.reason, 'complete', JSON.stringify(end));
        const session = runtime.client.getAgentController(controllerId).session(threadId);
        const page = await session.listMessages(threadId);
        const messages = Array.isArray(page) ? page : page.messages;

        return messages
            .filter((message) => message.role === 'assistant')
            .map(({ content: reply }) =>
                typeof reply === 'string' ? reply : reply.parts.map((part) => part.text ?? '').join(''),
            )
            .join('\n');
    } finally {
        observed.close();
    }
}

test(
    'turning off a workspace skill and instructions removes them from new model requests',
    { timeout: 35_000 },
    async (t) => {
        const { project, restart, write } = fixture(t);
        const skill =
            '---\nname: deploy\ndescription: Summarize the deployment checklist.\n---\nValidate the rollout.\n';
        const skillFile = write(project, '.htp/skills/deploy/SKILL.md', skill);
        write(project, 'AGENTS.md', 'Use the documented release workflow.\n');
        write(project, 'src/AGENTS.md', 'Write succinct function names.\n');
        write(project, 'src/feature/feature.ts', 'export const value = 2;\n');

        const runtime = await restart();
        const { controllerId } = await runtime.call('POST', '/htp/workspaces/open', { path: project });
        const rawSession = () => runtime.call('POST', '/htp/sessions', { workspacePath: project, modelId: MOCK_MODEL });
        const { view, set } = customizations(runtime, project);
        const before = await view();
        const ask = async (content) => turn(runtime, project, controllerId, (await rawSession()).id, content);
        const prompt = '[mock:prompt] "Summarize the deployment checklist." "Use the documented release workflow."';
        const initial = await ask(prompt);
        assert.match(initial, /"Summarize the deployment checklist\.": present/);
        assert.match(initial, /"Use the documented release workflow\.": present/);
        const nestedPrompt = '[mock:inspect] "Write succinct function names."';
        assert.match(await ask(nestedPrompt), /"Write succinct function names\.": present/);

        for (const item of [...before.skills, ...before.instructions]) {
            assert.equal((await set(item, false)).status, 200);
        }

        const after = await view();
        assert.equal(after.skills.find((item) => item.name === 'deploy').disabledByUser, true);
        const changed = await ask(prompt);
        assert.match(changed, /"Summarize the deployment checklist\.": absent/);
        assert.match(changed, /"Use the documented release workflow\.": absent/);
        assert.match(await ask(nestedPrompt), /"Write succinct function names\.": absent/);
        assert.equal(readFileSync(skillFile, 'utf8'), skill);
    },
);

test(
    'a disabled global agent stays visible and unavailable across workspaces and restarts',
    { timeout: 35_000 },
    async (t) => {
        const { data, project, restart, write } = fixture(t);
        write(
            data,
            'agents/release.agent.md',
            '---\nname: release\ndescription: Reviews a release\n---\nSummarize changes.\n',
        );
        let runtime = await restart();
        const { controllerId } = await runtime.call('POST', '/htp/workspaces/open', { path: project });
        let { view, set } = customizations(runtime, project);
        const session = await runtime.call('POST', '/htp/sessions', {
            workspacePath: project,
            modelId: MOCK_MODEL,
            modeId: 'agent:release',
        });

        assert.equal(session.modeId, 'agent:release');
        const agent = (await view()).agents.find((item) => item.name === 'release');
        assert.equal((await set(agent, false)).status, 200);
        assert.equal((await set({ toggleId: 'unknown' }, false)).status, 404);
        assert.equal((await customizations(runtime).view()).agents[0].disabledByUser, true);
        assert.match(await turn(runtime, project, controllerId, session.id, 'Still works'), /Still works/);
        const sessions = await runtime.call('GET', `/htp/sessions?workspace=${encodeURIComponent(project)}`);
        assert.equal(sessions.find((item) => item.id === session.id).modeId, 'ask');

        runtime = await restart();
        await runtime.call('POST', '/htp/workspaces/open', { path: project });
        ({ view, set } = customizations(runtime, project));
        const disabled = (await view()).agents.find((item) => item.name === 'release');
        assert.equal(disabled.disabledByUser, true);
        const models = () => runtime.call('GET', `/htp/models?workspace=${encodeURIComponent(project)}`);
        assert.equal(
            (await models()).modes.some((mode) => mode.id === 'agent:release'),
            false,
        );
        assert.equal((await set(disabled, true)).status, 200);
        assert.equal(
            (await models()).modes.some((mode) => mode.id === 'agent:release'),
            true,
        );
    },
);

test(
    'disabling a hook affects only that entry and disabling a server removes its tools',
    { timeout: 35_000 },
    async (t) => {
        const { data, project, restart, write } = fixture(t);
        const hooked = (id) => ({
            exec: process.execPath,
            args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(join(data, id))}, 'ran')`],
        });

        write(data, 'hooks/markers.json', { version: 1, hooks: { sessionStart: [hooked('first'), hooked('second')] } });
        const script = write(data, 'mcp-server.cjs', MCP_SERVER_SOURCE);
        write(data, 'mcp-config.json', { mcpServers: { fixture: { command: process.execPath, args: [script] } } });
        const types = 'const value: string = 42;\n';
        write(project, 'example.ts', types);
        const runtime = await restart();
        await runtime.call('POST', '/htp/workspaces/open', { path: project });
        const diagnostics = () =>
            runtime.call('POST', '/htp/lsp/query', {
                kind: 'diagnostics',
                workspacePath: project,
                path: 'example.ts',
                content: types,
            });
        const beforeLsp = await diagnostics();
        assert.equal(beforeLsp.kind, 'diagnostics', JSON.stringify(beforeLsp));
        assert.ok(beforeLsp.diagnostics.some((diagnostic) => diagnostic.severity === 'error'));
        const { view, set } = customizations(runtime, project);
        const before = await view();
        const server = before.mcpServers.find((item) => item.name === 'fixture');
        assert.deepEqual(server.tools, ['hello']);
        assert.equal(
            (
                await set(
                    before.hooks.find((hook) => hook.summary.includes(join(data, 'first'))),
                    false,
                )
            ).status,
            200,
        );
        assert.equal((await set(server, false)).status, 200);
        const lsp = before.lspServers.find((item) => item.name === 'typescript');
        assert.equal((await set(lsp, false)).status, 200);
        await runtime.call('POST', '/htp/sessions', { workspacePath: project, modelId: MOCK_MODEL });
        const after = await view();
        assert.equal(existsSync(join(data, 'first')), false);
        assert.equal(readFileSync(join(data, 'second'), 'utf8'), 'ran');
        assert.deepEqual(after.mcpServers.find((item) => item.name === 'fixture').tools, []);
        assert.equal(after.lspServers.find((item) => item.name === 'typescript').enabled, false);
        assert.deepEqual(await diagnostics(), { kind: 'diagnostics', diagnostics: [] });
        assert.equal((await set(server, true)).status, 200);
        assert.deepEqual((await view()).mcpServers.find((item) => item.name === 'fixture').tools, ['hello']);
    },
);
