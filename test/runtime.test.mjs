// End-to-end tests of the agent runtime process: its HTTP surface, the controller sessions behind it, and the
// Copilot-compatible configuration it picks up from a workspace and from the user's home.
import { once } from 'node:events';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { queuedMessageId } from '../dist/shared/queued-messages.js';
import { createWorkspace } from './helpers/fixture.mjs';
import { delay, observe, startRuntime } from './helpers/runtime.mjs';

const SCRIPTED = 'mock/scripted';
const ALTERNATE = 'mock/alternate';
const encode = encodeURIComponent;

describe('agent runtime', () => {
    let runtime;
    let workspace;
    let controllerId;
    let userHome;

    const sessionClient = (sessionId) => runtime.client.getAgentController(controllerId).session(sessionId);
    const customizations = async () => runtime.call('GET', `/htp/customizations?workspace=${encode(workspace.root)}`);
    const serverInfos = async () =>
        Object.fromEntries((await customizations()).mcpServers.map((server) => [server.name, server]));
    const newSession = (extra = {}) =>
        runtime.call('POST', '/htp/sessions', { workspacePath: workspace.root, modelId: SCRIPTED, ...extra });
    const file = (relative) => join(workspace.root, relative);

    before(async () => {
        userHome = mkdtempSync(join(tmpdir(), 'htp-test-home-'));
        const copilotHome = join(userHome, '.copilot');
        workspace = createWorkspace();
        mkdirSync(join(copilotHome, 'skills', 'greet'), { recursive: true });
        // One working user server and one that exits at once. The working one reports a variable of the workspace's
        // `.env` with a default, which shows whether that file is part of the environment.
        writeFileSync(
            join(copilotHome, 'mcp-config.json'),
            JSON.stringify({
                mcpServers: {
                    userServer: {
                        type: 'stdio',
                        command: 'node',
                        args: [join(workspace.root, 'mcp-server.cjs')],
                        env: { GREETING: 'dotenv=${HTP_TEST_DOTENV:-none}' },
                    },
                    brokenServer: { type: 'stdio', command: 'node', args: ['-e', 'process.exit(1)'] },
                },
            }),
        );
        writeFileSync(join(copilotHome, 'copilot-instructions.md'), 'Prefer concise answers.\n');
        writeFileSync(
            join(copilotHome, 'skills', 'greet', 'SKILL.md'),
            '---\nname: greet\ndescription: Greet the user\n---\nSay hello.\n',
        );
        // The machine's own Copilot and user configuration must not leak into the test.
        runtime = await startRuntime({ env: { HOME: userHome, COPILOT_HOME: copilotHome } });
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

    /** Text the assistant wrote in a session so far. */
    async function assistantText(sessionId, client = sessionClient(sessionId)) {
        const page = await client.listMessages(sessionId);
        const messages = Array.isArray(page) ? page : page.messages;
        const parts = (message) => {
            const { content } = message;

            if (typeof content === 'string') {
                return [content];
            }

            return (Array.isArray(content) ? content : (content?.parts ?? []))
                .map((part) => part.text ?? '')
                .filter(Boolean);
        };

        return messages
            .filter((message) => message.role === 'assistant')
            .flatMap((message) => parts(message))
            .join('\n');
    }

    /** Sends one message and resolves when its turn has ended without a failed step. */
    async function turn(session, content, options = {}) {
        const observed = observe(runtime.client, controllerId, session.id);

        try {
            await runtime.call('POST', `/htp/sessions/${session.id}/messages`, {
                workspacePath: workspace.root,
                content,
                ...options,
            });
            const end = await observed.waitFor((event) => event.type === 'agent_end', { label: 'turn end' });
            assert.deepEqual(
                observed.events.filter((event) => event.type === 'error'),
                [],
            );
            assert.equal(end.reason, 'complete');

            return { events: observed.events, text: await assistantText(session.id) };
        } finally {
            observed.close();
        }
    }

    const toolsRun = (events) =>
        events
            .filter((event) => event.type === 'tool_end')
            .map((event) => `${event.toolCallId}:${event.isError ? 'error' : 'ok'}`);

    /** Polls `read` until `predicate` accepts its result. */
    async function eventually(read, predicate, label, timeoutMs = 20000) {
        for (const start = performance.now(); ; await delay(200)) {
            const value = await read();

            if (predicate(value)) {
                return value;
            }

            if (performance.now() - start > timeoutMs) {
                throw new Error(`Timed out waiting for ${label}. Last value: ${JSON.stringify(value)}`);
            }
        }
    }

    it('manages durable memories through authenticated, validated, owner-scoped routes', async () => {
        const desktop = '/htp/memories';
        const telegram = `${desktop}?owner=${encode('["telegram","123","456"]')}`;
        const unauthenticated = await fetch(`${runtime.baseUrl}${desktop}`);
        assert.equal(unauthenticated.status, 401);
        assert.deepEqual(await runtime.call('GET', desktop), { notes: {} });
        assert.deepEqual(await runtime.call('GET', `${desktop}/owners`), [{ id: '["local"]', label: 'Desktop' }]);
        assert.deepEqual(await runtime.call('PUT', desktop, { key: 'preference', value: 'Desktop preference' }), {
            notes: { preference: 'Desktop preference' },
        });
        await runtime.call('PUT', telegram, { key: 'preference', value: 'Telegram preference' });
        const owners = await runtime.call('GET', `${desktop}/owners`);
        assert.equal(
            owners.some((owner) => owner.id === '["telegram","123","456"]'),
            true,
        );

        for (const payload of [
            { key: 'INVALID', value: 'note' },
            { key: 'note', value: '' },
            { key: 'note', value: 'x'.repeat(501) },
            {},
        ]) {
            assert.equal((await runtime.call('PUT', desktop, payload, { raw: true })).status, 400);
        }

        assert.equal((await runtime.call('GET', `${desktop}?owner=invalid`, undefined, { raw: true })).status, 400);
        assert.equal(
            (await runtime.call('GET', `${desktop}?workspace=${encode('/not-open')}`, undefined, { raw: true })).status,
            404,
        );
        assert.deepEqual(await runtime.call('PUT', desktop, { key: 'preference', value: 'Revised' }), {
            notes: { preference: 'Revised' },
        });
        assert.deepEqual(await runtime.call('PUT', desktop, { key: 'preference', value: null }), { notes: {} });
        assert.deepEqual(await runtime.call('GET', telegram), { notes: { preference: 'Telegram preference' } });
        assert.deepEqual(await runtime.call('DELETE', telegram), { notes: {} });
        assert.deepEqual(await runtime.call('GET', telegram), { notes: {} });
    });

    it('rejects requests without the launch token', async () => {
        const response = await fetch(`${runtime.baseUrl}/htp/bootstrap`);
        assert.equal(response.status, 401);
    });

    it('serves the harness, its settings and its models over CORS for the renderer', async () => {
        const preflight = await fetch(`${runtime.baseUrl}/htp/bootstrap`, {
            method: 'OPTIONS',
            headers: { Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'GET' },
        });

        assert.equal(preflight.status, 204);
        const bootstrap = await runtime.call('GET', '/htp/bootstrap');
        assert.equal(bootstrap.name, 'harness-the-power');
        assert.ok(bootstrap.providers.some((provider) => provider.id === 'mock'));
        assert.equal(bootstrap.copilotHome, join(userHome, '.copilot'));
        const settings = await runtime.call('GET', '/htp/settings');
        assert.equal(settings.permissionPreset, 'manual');
    });

    it('refuses a session on a model that does not exist, and says why', async () => {
        const unknownName = await runtime.call('POST', '/htp/sessions', { modelId: 'no-such-model' }, { raw: true });
        assert.equal(unknownName.status, 400);
        assert.match(unknownName.body.error, /not available/);
        // A full id is taken as given: the catalog can lag behind, for example right after a model is pulled into Ollama.
        const unknownId = await runtime.call('POST', '/htp/sessions', { modelId: 'mock/not-listed' });
        assert.equal(unknownId.modelId, 'mock/not-listed');
    });

    it('lists existing sessions while another workspace is still opening', async () => {
        const session = await runtime.call('POST', '/htp/sessions', { modelId: SCRIPTED });
        const folder = mkdtempSync(join(tmpdir(), 'htp-pending-workspace-'));
        const entered = Promise.withResolvers();
        const release = Promise.withResolvers();
        const mcp = createServer((_request, response) => {
            entered.resolve();
            void release.promise.then(() => response.writeHead(404).end());
        });

        mcp.listen(0, '127.0.0.1');
        await once(mcp, 'listening');
        writeFileSync(
            join(folder, '.mcp.json'),
            JSON.stringify({
                mcpServers: { slow: { type: 'http', url: `http://127.0.0.1:${mcp.address().port}/mcp` } },
            }),
        );
        const open = () => runtime.call('POST', '/htp/workspaces/open', { path: folder, trusted: true }, { raw: true });
        const opening = open();

        try {
            await Promise.race([entered.promise, opening.then(() => assert.fail('The MCP request never started'))]);
            const listed = await runtime.call('GET', '/htp/sessions?all=1', undefined, { raw: true });
            assert.equal(listed.status, 200, JSON.stringify(listed.body));
            assert.ok(listed.body.some(({ id }) => id === session.id));

            const repeated = open();
            release.resolve();
            const [first, second] = await Promise.all([opening, repeated]);
            assert.equal(first.status, 200);
            assert.deepEqual(second, first);
        } finally {
            release.resolve();
            await opening.catch(() => undefined);
            mcp.closeAllConnections();
            await new Promise((resolve) => mcp.close(resolve));
            await runtime.call('POST', '/htp/workspaces/close', { path: folder });
            await runtime.call('DELETE', `/htp/sessions/${session.id}`);
            rmSync(folder, { recursive: true, force: true });
        }
    });

    it('opens a workspace and reports its customizations, models and git status', async () => {
        const info = await runtime.call('POST', '/htp/workspaces/open', { path: workspace.root });
        controllerId = info.controllerId;
        assert.equal(info.name, workspace.root.slice(workspace.root.lastIndexOf('/') + 1));
        assert.equal(info.isGitRepo, true);
        assert.equal(info.trusted, false);
        assert.deepEqual(info.trustReasons, [
            '1 MCP server defined in this folder',
            '1 language server defined in this folder',
            'a .env file with variables for this workspace',
        ]);

        const custom = await customizations();
        const instruction = (relativePath) => custom.instructions.find((entry) => entry.relativePath === relativePath);
        assert.equal(instruction('AGENTS.md').activation, 'always');
        assert.equal(instruction('src/AGENTS.md').activation, 'nested');
        assert.equal(instruction('.github/instructions/typescript.instructions.md').activation, 'matching');
        assert.equal(instruction('.github/instructions/notes.instructions.md').activation, 'manual');
        assert.ok(
            instruction('~/.copilot/copilot-instructions.md'),
            'user instructions are read from the Copilot home',
        );

        const skill = (name) => custom.skills.find((entry) => entry.name === name);
        assert.equal(skill('deploy').scope, 'workspace');
        assert.equal(skill('audit').scope, 'workspace');
        assert.equal(skill('greet').scope, 'user');
        assert.match(skill('broken').error, /name/i);

        const agents = custom.agents.map((agent) => agent.name);
        assert.deepEqual(agents.sort(), [
            'Reviewer',
            'bare',
            'chain-a',
            'chain-b',
            'delegator',
            'explorer',
            'ghost',
            'picky',
            'seeker',
        ]);
        assert.deepEqual(
            custom.agents.find((agent) => agent.name === 'explorer').tools,
            ['read', 'search'],
            'Claude tool names map to Copilot aliases',
        );

        const languageServer = (name) => custom.lspServers.find((entry) => entry.name === name);
        assert.equal(languageServer('typescript').scope, 'builtin');
        assert.match(
            languageServer('marker').error ?? '',
            /trust/i,
            'a language server the folder defines waits for trust',
        );

        const { models, modes, defaultModelId } = await runtime.call(
            'GET',
            `/htp/models?workspace=${encode(workspace.root)}`,
        );

        assert.ok(models.some((model) => model.id === SCRIPTED));
        assert.equal(defaultModelId, SCRIPTED);
        // The built-in modes, then one for every custom agent the folder has a file for.
        assert.deepEqual(
            modes.map((mode) => mode.id).sort(),
            [
                ...custom.agents.map((agent) => `agent:${agent.name.toLowerCase()}`),
                'agent-router',
                'ask',
                'build',
                'plan',
                'review',
            ].sort(),
        );
        assert.equal(
            modes.find((mode) => mode.id === 'agent:reviewer').modelId,
            ALTERNATE,
            'the agent file names a model by its bare name',
        );
        assert.equal(modes.find((mode) => mode.id === 'agent:explorer').modelId, undefined);

        const status = await runtime.call('GET', `/htp/git/status?workspace=${encode(workspace.root)}`);
        assert.deepEqual(status.files.map((entry) => `${entry.status} ${entry.path}`).sort(), [
            'modified app.ts',
            'untracked notes.txt',
        ]);
        const diff = await runtime.call('GET', `/htp/git/diff?workspace=${encode(workspace.root)}&path=app.ts`);
        assert.match(diff.original, /"text"/);
        assert.match(diff.modified, /42/);
        assert.match(diff.diff, /-export const answer/);
    });

    it('uses the configured title model or the conversation model when the setting is cleared', async () => {
        const opened = await runtime.call('POST', '/htp/workspaces/open', { path: workspace.root });
        controllerId = opened.controllerId;
        const query = `?workspace=${encode(workspace.root)}`;
        const invalid = await runtime.call('PUT', '/htp/settings', { titleModelId: 'invalid' }, { raw: true });
        assert.equal(invalid.status, 400);

        try {
            await runtime.call('PUT', '/htp/settings', { titleModelId: ALTERNATE });
            assert.equal((await runtime.call('GET', '/htp/settings')).titleModelId, ALTERNATE);
            const session = await newSession();
            const summary = async () =>
                (await runtime.call('GET', `/htp/sessions${query}`)).find(({ id }) => id === session.id);

            await turn(session, 'Suggest a test plan. [fixture:title]');
            await eventually(summary, ({ title }) => title === 'Title generated by alternate', 'automatic title');
            assert.equal((await sessionClient(session.id).state()).modelId, SCRIPTED);
            await runtime.call('PUT', '/htp/settings', { titleModelId: null });
            const defaultSession = await newSession();
            await turn(defaultSession, 'Plan another test. [fixture:title]');
            await eventually(
                async () =>
                    (await runtime.call('GET', `/htp/sessions${query}`)).find(({ id }) => id === defaultSession.id),
                ({ title }) => title === 'Title generated by scripted',
                'title from the conversation model',
            );
        } finally {
            await runtime.call('PUT', '/htp/settings', { titleModelId: null });
        }
    });

    it('exposes valid handoffs and records the agent that completed the turn across mode switches', async () => {
        const path = file('.github/agents/reviewer.agent.md');
        const original = readFileSync(path, 'utf8');
        writeFileSync(
            path,
            original.replace(
                '\n---\n',
                `
handoffs:
  - label: Implement
    agent: agent
    prompt: Implement the reviewed change.
  - label: Review again
    agent: REVIEWER
    prompt: Review the updated change.
    send: true
    model: mock/alternate
  - label: Missing agent
    agent: absent
    prompt: Continue.
  - label: Invalid send
    agent: plan
    prompt: Continue.
    send: 'true'
  - label: Routing mode
    agent: agent-router
    prompt: Continue.
---
`,
            ),
        );

        try {
            const opened = await runtime.call('POST', '/htp/workspaces/open', { path: workspace.root });
            controllerId = opened.controllerId;
            const { agents } = await customizations();
            assert.deepEqual(agents.find(({ id }) => id === 'agent:reviewer').handoffWarnings, [
                'Handoff “Missing agent” targets unavailable agent “absent”.',
                'Handoff “Routing mode” targets unavailable agent “agent-router”.',
            ]);
            const query = `?workspace=${encode(workspace.root)}`;
            const { modes } = await runtime.call('GET', `/htp/models${query}`);
            assert.deepEqual(modes.find(({ id }) => id === 'agent:reviewer').handoffs, [
                { label: 'Implement', modeId: 'build', prompt: 'Implement the reviewed change.', send: false },
                {
                    label: 'Review again',
                    modeId: 'agent:reviewer',
                    prompt: 'Review the updated change.',
                    send: true,
                    model: 'mock/alternate',
                },
            ]);
            const session = await newSession({ modeId: 'agent:reviewer' });
            await turn(session, 'Review the change.');
            const status = () => runtime.call('GET', `/htp/sessions/${session.id}/run-status${query}`);
            const completed = await eventually(status, ({ current }) => current?.state === 'complete', 'completed run');
            assert.equal(completed.current.modeId, 'agent:reviewer');
            await sessionClient(session.id).switchMode('build');
            assert.equal((await status()).current.modeId, 'agent:reviewer');
            await turn(session, 'Implement the reviewed change.');
            const next = await eventually(
                status,
                ({ current }) => current?.state === 'complete' && current.id !== completed.current.id,
                'completed implementation run',
            );

            assert.equal(next.current.modeId, 'build');
            const { messages } = await sessionClient(session.id).listMessages(session.id, {
                orderBy: { field: 'createdAt', direction: 'ASC' },
            });

            assert.deepEqual(
                messages
                    .filter(({ role, content }) => role === 'user' || content.metadata?.signal?.type === 'user')
                    .flatMap(({ content }) => content.parts.map(({ text }) => text)),
                ['Review the change.', 'Implement the reviewed change.'],
            );
        } finally {
            writeFileSync(path, original);
        }
    });

    it('starts only the confirmed tool handoff in the same session and rejects duplicate decisions', async () => {
        const opened = await runtime.call('POST', '/htp/workspaces/open', { path: workspace.root });
        controllerId = opened.controllerId;
        const session = await newSession({ modeId: 'build' });
        const query = `?workspace=${encode(workspace.root)}`;
        const status = () => runtime.call('GET', `/htp/sessions/${session.id}/run-status${query}`);
        const decide = (runId, choice) =>
            runtime.call('POST', `/htp/sessions/${session.id}/handoff${query}`, { runId, choice }, { raw: true });

        await turn(session, '[mock:handoff]');
        const completed = await eventually(status, ({ current }) => current?.state === 'complete', 'handoff offer');
        assert.deepEqual(completed.current.handoff, {
            message: 'How should we continue?',
            choices: [
                {
                    label: 'Review first',
                    agentName: 'Reviewer',
                    modeId: 'agent:reviewer',
                    prompt: 'Review the proposal.',
                    modelId: ALTERNATE,
                },
                { label: 'Implement', agentName: 'Agent', modeId: 'build', prompt: 'Implement the proposal.' },
            ],
        });
        assert.equal((await sessionClient(session.id).state()).modeId, 'build');
        assert.equal((await decide(completed.current.id, null)).status, 200);
        assert.equal((await status()).current.handoff, undefined);
        assert.equal((await decide(completed.current.id, 0)).status, 409);
        assert.equal((await sessionClient(session.id).state()).modeId, 'build');

        await turn(session, '[mock:handoff]');
        const next = await eventually(
            status,
            ({ current }) => current?.state === 'complete' && current.id !== completed.current.id,
            'second handoff offer',
        );

        assert.ok(next.current.handoff, 'the current run has an actionable handoff');
        assert.equal((await decide(completed.current.id, 0)).status, 409);
        assert.deepEqual((await status()).current.handoff, next.current.handoff);
        assert.equal((await sessionClient(session.id).state()).modeId, 'build');
        const observed = observe(runtime.client, controllerId, session.id);

        try {
            const decisions = await Promise.all([decide(next.current.id, 0), decide(next.current.id, 0)]);
            assert.deepEqual(decisions.map(({ status }) => status).sort(), [200, 409]);
            await observed.waitFor((event) => event.type === 'agent_end' && event.reason === 'complete');
        } finally {
            observed.close();
        }

        const final = await sessionClient(session.id).state();
        assert.equal(final.modeId, 'agent:reviewer');
        assert.equal(final.modelId, ALTERNATE);
        const { messages } = await sessionClient(session.id).listMessages(session.id, {
            orderBy: { field: 'createdAt', direction: 'ASC' },
        });

        assert.deepEqual(
            messages
                .filter(({ role, content }) => role === 'user' || content.metadata?.signal?.type === 'user')
                .flatMap(({ content }) => content.parts.filter(({ type }) => type === 'text').map(({ text }) => text)),
            ['[mock:handoff]', '[mock:handoff]', 'Review the proposal.'],
        );
    });

    it('rejects an entire tool offer when one of its destinations is invalid', async () => {
        const opened = await runtime.call('POST', '/htp/workspaces/open', { path: workspace.root });
        controllerId = opened.controllerId;
        const session = await newSession({ modeId: 'build' });
        await turn(session, '[mock:handoff-invalid]');
        const status = () =>
            runtime.call('GET', `/htp/sessions/${session.id}/run-status?workspace=${encode(workspace.root)}`);
        const completed = await eventually(
            status,
            ({ current }) => current?.state === 'complete',
            'rejected handoff turn',
        );

        assert.equal(completed.current.handoff, undefined);
        assert.match(await assistantText(session.id), /Handoff agent is unavailable: Unknown agent/);
    });

    it('offers the handoff tool only on interactive dispatches and when allowed by the mode', async () => {
        const opened = await runtime.call('POST', '/htp/workspaces/open', { path: workspace.root });
        controllerId = opened.controllerId;
        const source = await newSession({ modeId: 'build' });
        const observed = observe(runtime.client, controllerId, source.id);

        try {
            await sessionClient(source.id).sendMessage('[mock:tools]');
            await observed.waitFor((event) => event.type === 'agent_end' && event.reason === 'complete');
            assert.doesNotMatch(await assistantText(source.id), /\brequest_agent_handoff\b/);
        } finally {
            observed.close();
        }

        const restricted = await newSession({ modeId: 'agent:reviewer' });
        assert.doesNotMatch((await turn(restricted, '[mock:tools]')).text, /\brequest_agent_handoff\b/);
        assert.match((await turn(source, '[mock:tools]')).text, /\brequest_agent_handoff\b/);
    });

    it('hides selected tools for one message and restores them on the next turn', async () => {
        controllerId ??= (await runtime.call('POST', '/htp/workspaces/open', { path: workspace.root })).controllerId;
        const session = await newSession({ modeId: 'build' });
        const restricted = await turn(session, '[mock:tools]', {
            disabledTools: ['find_files', 'request_agent_handoff'],
        });

        assert.doesNotMatch(restricted.text, /\b(?:find_files|request_agent_handoff)\b/u);
        assert.match(restricted.text, /\bview\b/u);

        const restored = await turn(session, '[mock:tools]');
        assert.match(restored.text, /\bfind_files\b/u);
        assert.match(restored.text, /\brequest_agent_handoff\b/u);
    });

    it('intersects a queued message tool selection with the active mode', async () => {
        controllerId ??= (await runtime.call('POST', '/htp/workspaces/open', { path: workspace.root })).controllerId;
        const session = await newSession({ modeId: 'ask' });
        const { text } = await turn(session, '[mock:tools]', {
            queue: true,
            queuedMessageId: queuedMessageId(),
            disabledTools: ['find_files'],
        });

        assert.doesNotMatch(text, /\b(?:find_files|write_file)\b/u);
        assert.match(text, /\bview\b/u);
    });

    it('keeps a queued message’s tool selection when the active turn finishes naturally', async () => {
        controllerId ??= (await runtime.call('POST', '/htp/workspaces/open', { path: workspace.root })).controllerId;
        const session = await newSession({ modeId: 'build' });
        const observed = observe(runtime.client, controllerId, session.id);
        const endpoint = `/htp/sessions/${session.id}/messages`;
        const workspacePath = workspace.root;
        const id = queuedMessageId();

        try {
            await runtime.call('POST', endpoint, { workspacePath, content: '[mock:slow]' });
            await observed.waitFor((event) => event.type === 'message_update' && event.event.type === 'text-delta');
            await runtime.call('POST', endpoint, {
                workspacePath,
                content: '[mock:tools]',
                queue: true,
                queuedMessageId: id,
                disabledTools: ['find_files'],
            });
            const queued = await observed.waitFor((event) => event.type === 'follow_up_queued' && event.count === 1);
            const firstEnd = await observed.waitFor((event) => event.type === 'agent_end');
            assert.equal(firstEnd.reason, 'complete');
            const delivered = await observed.waitFor(
                (event) => event.type === 'message_start' && event.message.id === id,
            );

            assert.ok(observed.events.indexOf(queued) < observed.events.indexOf(firstEnd));
            assert.ok(observed.events.indexOf(firstEnd) < observed.events.indexOf(delivered));
            const completed = await observed.waitFor((event) => event.type === 'agent_end' && event !== firstEnd);
            assert.equal(completed.reason, 'complete');
            const text = await assistantText(session.id);
            assert.doesNotMatch(text, /\bfind_files\b/u);
            assert.match(text, /\bview\b/u);
        } finally {
            observed.close();
        }
    });

    it('keeps a queued message’s tool selection when it is steered', async () => {
        controllerId ??= (await runtime.call('POST', '/htp/workspaces/open', { path: workspace.root })).controllerId;
        const session = await newSession({ modeId: 'build' });
        const observed = observe(runtime.client, controllerId, session.id);
        const endpoint = `/htp/sessions/${session.id}/messages`;
        const queued = { workspacePath: workspace.root, content: '[mock:tools]', queuedMessageId: queuedMessageId() };

        try {
            await runtime.call('POST', endpoint, { workspacePath: workspace.root, content: '[mock:slow]' });
            await observed.waitFor((event) => event.type === 'message_update' && event.event.type === 'text-delta');
            await runtime.call('POST', endpoint, { ...queued, queue: true, disabledTools: ['find_files'] });
            await observed.waitFor((event) => event.type === 'follow_up_queued' && event.count === 1);
            await runtime.call('POST', endpoint, { ...queued, steer: true });
            await observed.waitFor((event) => event.type === 'agent_end' && event.reason === 'complete');
            const text = await assistantText(session.id);
            assert.doesNotMatch(text, /\bfind_files\b/u);
            assert.match(text, /\bview\b/u);
        } finally {
            observed.close();
        }
    });

    it('delivers a WebP as native image input and persists it with direct and queued user messages', async () => {
        controllerId ??= (await runtime.call('POST', '/htp/workspaces/open', { path: workspace.root })).controllerId;
        const data = 'data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA';

        for (const options of [{}, { queue: true, queuedMessageId: queuedMessageId() }]) {
            const session = await newSession({ modeId: 'build' });
            const { text } = await turn(session, '[mock:image-input]', {
                ...options,
                images: [{ filename: 'pixel.webp', mediaType: 'image/webp', data }],
            });

            assert.match(text, /Received image: image\/webp/u);
            const page = await sessionClient(session.id).listMessages(session.id);
            assert.ok(JSON.stringify(page).includes(data), 'the image is stored with the message');
        }
    });

    it('rejects replacement images when steering a queued turn and keeps its original image', async () => {
        controllerId ??= (await runtime.call('POST', '/htp/workspaces/open', { path: workspace.root })).controllerId;
        const session = await newSession({ modeId: 'build' });
        const observed = observe(runtime.client, controllerId, session.id);
        const endpoint = `/htp/sessions/${session.id}/messages`;
        const queued = {
            workspacePath: workspace.root,
            content: '[mock:image-input]',
            queuedMessageId: queuedMessageId(),
        };
        const images = [
            {
                filename: 'pixel.webp',
                mediaType: 'image/webp',
                data: 'data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA',
            },
        ];

        try {
            await runtime.call('POST', endpoint, { workspacePath: workspace.root, content: '[mock:slow]' });
            await observed.waitFor((event) => event.type === 'message_update' && event.event.type === 'text-delta');
            await runtime.call('POST', endpoint, { ...queued, queue: true, images });
            await observed.waitFor((event) => event.type === 'follow_up_queued' && event.count === 1);
            const rejected = await runtime.call('POST', endpoint, { ...queued, steer: true, images }, { raw: true });
            assert.equal(rejected.status, 400);
            assert.match(rejected.body.error, /keeps its original images/u);
            await runtime.call('POST', endpoint, { ...queued, steer: true });
            await observed.waitFor((event) => event.type === 'agent_end' && event.reason === 'complete');
            assert.match(await assistantText(session.id), /Received image: image\/webp/u);
        } finally {
            observed.close();
        }
    });

    it('rejects image attachments specified as remote URLs or with mismatched content', async () => {
        const session = await newSession({ workspacePath: undefined });
        const result = await runtime.call(
            'POST',
            `/htp/sessions/${session.id}/messages`,
            {
                content: 'Fixture',
                images: [
                    { filename: 'pixel.webp', mediaType: 'image/webp', data: 'https://example.invalid/pixel.webp' },
                ],
            },
            { raw: true },
        );

        assert.equal(result.status, 400);
        assert.match(result.body.error, /Invalid image attachment data/u);
        const mismatch = await runtime.call(
            'POST',
            `/htp/sessions/${session.id}/messages`,
            {
                content: 'Fixture',
                images: [
                    {
                        filename: 'pixel.webp',
                        mediaType: 'image/webp',
                        data: 'data:image/webp;base64,bm90IGFuIGltYWdl',
                    },
                ],
            },
            { raw: true },
        );

        assert.equal(mismatch.status, 400);
        assert.match(mismatch.body.error, /does not match its declared format/u);
    });

    it('rejects a malformed disabled tool list', async () => {
        const session = await newSession({ workspacePath: undefined });
        const result = await runtime.call(
            'POST',
            `/htp/sessions/${session.id}/messages`,
            {
                content: 'Fixture',
                disabledTools: ['find_files', false],
            },
            { raw: true },
        );

        assert.equal(result.status, 400);
        assert.match(result.body.error, /Expected a list of disabled tool names/u);
    });

    const agentAnswer = async (session, content) => {
        const observed = observe(runtime.client, controllerId, session.id);

        try {
            await runtime.call('POST', `/htp/sessions/${session.id}/messages`, {
                workspacePath: workspace.root,
                content,
            });
            const approval = await observed.waitFor(
                (event) => event.type === 'tool_approval_required' || event.type === 'agent_end',
                { label: 'approval or turn end' },
            );

            if (approval.type === 'tool_approval_required') {
                assert.equal((await sessionClient(session.id).approveTool(approval.toolCallId, true)).ok, true);
                await observed.waitFor((event) => event.type === 'agent_end', { label: 'turn end' });
            }

            assert.deepEqual(
                observed.events.filter((event) => event.type === 'error'),
                [],
            );

            return assistantText(session.id);
        } finally {
            observed.close();
        }
    };

    it('runs nothing a folder defines, and applies none of its variables, until the folder is trusted', async () => {
        const info = () =>
            runtime
                .call('GET', '/htp/bootstrap')
                .then((bootstrap) => bootstrap.workspaces.find((entry) => entry.path === workspace.root));

        assert.deepEqual((await info()).trustReasons, [
            '1 MCP server defined in this folder',
            '1 language server defined in this folder',
            'a .env file with variables for this workspace',
        ]);

        const before = await serverInfos();
        assert.equal(before.localServer.enabled, false, 'a program from the folder does not run before trust');
        assert.match(before.localServer.error ?? '', /trust/i);
        assert.equal(before.remoteServer.enabled, true, 'a remote server runs elsewhere, so it needs no trust');

        // A file of the type the folder's language server covers would start it.
        await runtime.call('POST', '/htp/lsp/query', {
            kind: 'diagnostics',
            workspacePath: workspace.root,
            path: 'sample.marker',
            content: '',
        });
        assert.equal(
            existsSync(file('lsp-started.txt')),
            false,
            'the language server the folder defines did not start',
        );

        const failing = await eventually(
            serverInfos,
            (servers) => servers.brokenServer.status === 'error' && servers.remoteServer.status === 'error',
            'failing servers to report an error',
        );

        assert.match(failing.brokenServer.error ?? '', /./, 'a failing server says why');

        // The user's own servers run regardless, and never read the folder's `.env`.
        const viaUser = await agentAnswer(await newSession(), 'Ask the user server [mock:mcp-user]');
        assert.match(viaUser, /Hello harness from the test MCP server \(dotenv=none\)/);

        await runtime.call('POST', '/htp/workspaces/trust', { path: workspace.root, trusted: true });
        assert.deepEqual((await info()).trustReasons, []);
        const connected = await eventually(
            serverInfos,
            (servers) => servers.localServer.status === 'connected',
            'the trusted server to connect',
        );

        assert.deepEqual(connected.localServer.tools, ['hello']);
        // The marker is not a language server, so this query only ends when the client gives up on it; the file is the proof.
        void runtime
            .call('POST', '/htp/lsp/query', {
                kind: 'diagnostics',
                workspacePath: workspace.root,
                path: 'sample.marker',
                content: '',
            })
            .catch(() => undefined);
        await eventually(
            () => existsSync(file('lsp-started.txt')),
            (started) => started,
            'the language server the folder defines to start once it is trusted',
        );

        const viaWorkspace = await agentAnswer(await newSession(), 'Greet the harness [mock:mcp]');
        assert.match(
            viaWorkspace,
            /Hello harness from the test MCP server \(dotenv=from-workspace-env\)/,
            "the folder's `.env` reaches its own servers",
        );
        const viaUserAfter = await agentAnswer(await newSession(), 'Ask the user server [mock:mcp-user]');
        assert.match(viaUserAfter, /\(dotenv=none\)/, "the user's servers still use only global variables after trust");
    });

    it('brings instruction files and skills into the conversation as the agent needs them', async () => {
        const session = await newSession();
        const first = await turn(
            session,
            '[mock:prompt] "Run `npm test` after changes." "Answer in English." "Prefer concise answers." "Deploy the service to production" "Greet the user" "Keep functions small."',
        );

        assert.match(first.text, /"Run `npm test` after changes\.": present/, 'root AGENTS.md');
        assert.match(first.text, /"Answer in English\.": present/, '.github/copilot-instructions.md');
        assert.match(first.text, /"Prefer concise answers\.": present/, 'user instructions');
        assert.match(
            first.text,
            /"Deploy the service to production": present/,
            'a workspace skill is offered to the model',
        );
        assert.match(first.text, /"Greet the user": present/, 'a user skill is offered to the model');
        assert.match(
            first.text,
            /"Keep functions small\.": absent/,
            'instructions for a subfolder wait until the agent looks at a file there',
        );

        const second = await turn(session, '[mock:inspect] "Keep functions small." "Use explicit return types."');
        assert.deepEqual(toolsRun(second.events), ['call-inspect:ok']);
        assert.match(second.text, /"Keep functions small\.": present/, 'AGENTS.md of the folder the file is in');
        assert.match(
            second.text,
            /"Use explicit return types\.": present/,
            'path instructions whose applyTo matches the file',
        );
    });

    it('runs a tool call and answers with its result', async () => {
        const nested = file('root-listing-fixture');
        mkdirSync(nested);
        writeFileSync(join(nested, 'NESTED_LISTING_CANARY.txt'), 'Nested files are outside the root listing.');

        try {
            if (!controllerId) {
                const info = await runtime.call('POST', '/htp/workspaces/open', { path: workspace.root });
                controllerId = info.controllerId;
            }

            const session = await newSession();
            const { events, text } = await turn(session, 'List the files [mock:files]');
            assert.deepEqual(toolsRun(events), ['call-files:ok']);
            assert.ok(events.some((event) => event.type === 'tool_start' && event.toolName === 'find_files'));
            assert.ok(events.some((event) => event.type === 'message_update' && event.event.type === 'text-delta'));
            assert.match(text, /I listed the workspace root/);
            assert.match(text, /README\.md/, 'the answer repeats what the tool returned');
            assert.match(text, /root-listing-fixture/, 'root folders remain visible');
            assert.doesNotMatch(text, /NESTED_LISTING_CANARY/, 'the root listing does not recurse into folders');
        } finally {
            rmSync(nested, { recursive: true, force: true });
        }
    });

    it('rejects malformed and misplaced queued-message IDs', async () => {
        const session = await newSession({ workspacePath: undefined });
        const url = `/htp/sessions/${session.id}`;
        const id = queuedMessageId();
        const send = (patch) =>
            runtime.call('POST', `${url}/messages`, { content: 'Fixture', ...patch }, { raw: true });

        for (const patch of [
            { queue: true, queuedMessageId: 'invalid' },
            { queuedMessageId: id },
            { queue: true, queuedMessageId: id.replace(/^htp/u, 'other') },
        ]) {
            const result = await send(patch);
            assert.equal(result.status, 400);
            assert.match(result.body.error, /Invalid queued message ID/);
        }

        const deleted = await runtime.call('DELETE', `${url}/queued-messages/invalid`, undefined, { raw: true });
        assert.equal(deleted.status, 400);
        assert.match(deleted.body.error, /Invalid queued message ID/);
    });

    it('cancels and steers non-head queued messages while delivering the retained messages in order', async () => {
        controllerId ??= (await runtime.call('POST', '/htp/workspaces/open', { path: workspace.root })).controllerId;
        const session = await newSession();
        const observed = observe(runtime.client, controllerId, session.id);
        const endpoint = `/htp/sessions/${session.id}/messages`;
        const workspacePath = workspace.root;
        const ids = Array.from({ length: 4 }, queuedMessageId);
        const [first, cancelled, promoted, remaining] = ids;
        const sharedText = 'Identical follow-up fixture';
        const steer = (content = sharedText) =>
            runtime.call(
                'POST',
                endpoint,
                { workspacePath, content, steer: true, queuedMessageId: promoted },
                { raw: true },
            );

        try {
            await runtime.call('POST', endpoint, { workspacePath, content: '[mock:slow]' });
            await observed.waitFor((event) => event.type === 'message_update' && event.event.type === 'text-delta', {
                label: 'original reply streaming',
            });
            const texts = ['First retained fixture', sharedText, sharedText, 'Remaining follow-up fixture'];

            for (const [index, queuedMessageId] of ids.entries()) {
                const content = texts[index];
                await runtime.call('POST', endpoint, { workspacePath, content, queue: true, queuedMessageId });
            }

            await observed.waitFor((event) => event.type === 'follow_up_queued' && event.count === 4);
            const snapshot = `/htp/sessions/${session.id}/queued-messages?workspace=${encode(workspacePath)}`;
            const pending = () => runtime.call('GET', snapshot);
            assert.deepEqual(
                await pending(),
                ids.map((id, index) => ({ id, text: texts[index] })),
            );
            assert.equal((await steer('Substitute fixture direction')).status, 409);
            assert.deepEqual(
                (await pending()).map(({ id }) => id),
                ids,
            );
            const cancelPath = `/htp/sessions/${session.id}/queued-messages/${cancelled}?workspace=${encode(workspacePath)}`;
            await runtime.call('DELETE', cancelPath);
            assert.deepEqual(
                (await pending()).map(({ id }) => id),
                [first, promoted, remaining],
            );
            assert.equal((await runtime.call('DELETE', cancelPath, undefined, { raw: true })).status, 410);
            assert.ok(
                !observed.events.some((event) => event.type === 'agent_end'),
                'cancel only removes the queued item',
            );
            assert.equal((await steer()).status, 200);
            await observed.waitFor((event) => event.type === 'agent_end' && event.reason === 'aborted');
            assert.equal((await steer()).status, 410, 'a repeat must not steer the same item twice');
            await observed.waitFor((event) => event.type === 'message_start' && event.message.id === remaining);
            await eventually(
                () => assistantText(session.id),
                (text) => text.includes(sharedText) && text.includes('Remaining follow-up fixture'),
                'the steering reply and remaining queued reply',
            );
            const { messages } = await sessionClient(session.id).listMessages(session.id, {
                orderBy: { field: 'createdAt', direction: 'ASC' },
            });
            const input = messages.filter(
                ({ role, content }) => role === 'user' || content.metadata?.signal?.type === 'user',
            );

            assert.ok(
                input.some(({ id }) => id === remaining),
                'the retained follow-up was delivered with its original ID',
            );
            const matching = input.filter(({ content }) =>
                content.parts.some(({ type, text }) => type === 'text' && text === sharedText),
            );

            assert.equal(matching.length, 1, 'only the steered copy of the identical messages was delivered');
            assert.ok(input.indexOf(matching[0]) < input.findIndex(({ id }) => id === first));
            assert.deepEqual(
                input.filter(({ id }) => id === first || id === remaining).map(({ id }) => id),
                [first, remaining],
            );
            assert.ok(!input.some(({ id }) => id === cancelled || id === promoted));
            assert.deepEqual(await pending(), []);
        } finally {
            observed.close();
        }
    });

    it('delivers a queued request immediately when the session is already idle', async () => {
        controllerId ??= (await runtime.call('POST', '/htp/workspaces/open', { path: workspace.root })).controllerId;
        const session = await newSession();
        const observed = observe(runtime.client, controllerId, session.id);
        const id = queuedMessageId();

        try {
            await runtime.call('POST', `/htp/sessions/${session.id}/messages`, {
                workspacePath: workspace.root,
                content: 'Idle follow-up fixture',
                queue: true,
                queuedMessageId: id,
            });
            await observed.waitFor((event) => event.type === 'message_start' && event.message.id === id);
            await observed.waitFor((event) => event.type === 'agent_end' && event.reason === 'complete');
            const response = await runtime.call(
                'DELETE',
                `/htp/sessions/${session.id}/queued-messages/${id}?workspace=${encode(workspace.root)}`,
                undefined,
                { raw: true },
            );

            assert.equal(response.status, 410);
        } finally {
            observed.close();
        }
    });

    it('steers an active turn and keeps its queued follow-up', async () => {
        const session = await newSession();
        const observed = observe(runtime.client, controllerId, session.id);
        const endpoint = `/htp/sessions/${session.id}/messages`;

        try {
            await runtime.call('POST', endpoint, { workspacePath: workspace.root, content: '[mock:slow]' });
            await observed.waitFor((event) => event.type === 'message_update' && event.event.type === 'text-delta', {
                label: 'original reply streaming',
            });
            await sessionClient(session.id).followUp('Queued fixture direction');
            await observed.waitFor((event) => event.type === 'follow_up_queued' && event.count === 1, {
                label: 'follow-up pending',
            });
            const steered = await runtime.call(
                'POST',
                endpoint,
                {
                    workspacePath: workspace.root,
                    content: 'Steering fixture direction',
                    steer: true,
                },
                { raw: true },
            );

            assert.equal(steered.status, 200);
            await observed.waitFor((event) => event.type === 'agent_end' && event.reason === 'aborted', {
                label: 'original turn interrupted',
            });
            await eventually(
                () => assistantText(session.id),
                (text) =>
                    /You said:.*Steering fixture direction/.test(text) &&
                    /You said:.*Queued fixture direction/.test(text),
                'the steering reply and the queued reply',
            );
            const { messages } = await sessionClient(session.id).listMessages(session.id, {
                orderBy: { field: 'createdAt', direction: 'ASC' },
            });
            const replies = messages
                .filter(({ role }) => role === 'assistant')
                .map(({ content }) =>
                    content.parts
                        .filter(({ type }) => type === 'text')
                        .map(({ text }) => text)
                        .join(''),
                );

            assert.doesNotMatch(replies.join('\n'), /Done working slowly/);
            const directionReplies = replies.filter((reply) => reply.includes('fixture direction'));
            assert.equal(directionReplies.length, 2);
            assert.match(directionReplies[0], /Steering fixture direction/);
            assert.match(directionReplies[1], /Queued fixture direction/);
        } finally {
            observed.close();
        }
    });

    it('edits files without asking, and lists them as the changes of the session', async () => {
        const session = await newSession();
        await turn(session, 'Take a note [mock:write]');
        assert.equal(
            readFileSync(file('mock-note.md'), 'utf8'),
            '# Mock note\n\nWritten by the scripted mock model.\n',
        );
        const edits = await runtime.call(
            'GET',
            `/htp/sessions/${session.id}/edits?workspace=${encode(workspace.root)}`,
        );

        assert.equal(edits[0].path, 'mock-note.md');
        assert.equal(edits[0].status, 'untracked', 'session edits pick up the git status of their file');
        assert.equal(edits[0].additions, 3);
    });

    it('keeps reopened chats bound to their own threads in a shared workspace', async () => {
        const open = await runtime.call('POST', '/htp/workspaces/open', { path: workspace.root });
        const older = await newSession();
        await runtime.call('POST', `/htp/sessions/${older.id}/done`, {
            workspacePath: workspace.root,
            done: false,
        });
        const newer = await newSession();
        const controller = runtime.client.getAgentController(open.controllerId);
        const oldClient = controller.session(older.id);
        const resume = (id, path = workspace.root) =>
            runtime.call('POST', `/htp/sessions/${id}/resume?workspace=${encode(path)}`, undefined, { raw: true });
        const boundThread = async () => (await oldClient.state()).threadId;

        // The legacy reconnect starts a live session by id without specifying its stored thread.
        assert.equal((await oldClient.create()).threadId, newer.id);
        assert.equal((await resume(older.id)).status, 200);
        assert.equal(await boundThread(), older.id);
        assert.equal((await resume('missing-thread')).status, 404);
        assert.equal((await resume(older.id, '')).status, 404);

        // A send must also repair a stale binding when it reaches the runtime before the view reconnects.
        assert.equal((await oldClient.create({ threadId: newer.id })).threadId, newer.id);
        const message = 'Message for the older thread only';
        const observed = observe(runtime.client, open.controllerId, older.id);

        try {
            await runtime.call('POST', `/htp/sessions/${older.id}/messages`, {
                workspacePath: workspace.root,
                content: message,
            });
            assert.equal(
                (await observed.waitFor((event) => event.type === 'agent_end', { label: 'older chat reply' })).reason,
                'complete',
            );
        } finally {
            observed.close();
        }

        assert.equal(await boundThread(), older.id);
        const olderMessages = await oldClient.listMessages(older.id);
        const newerMessages = await controller.session(newer.id).listMessages(newer.id);
        assert.ok(JSON.stringify(olderMessages).includes(message));
        assert.ok(!JSON.stringify(newerMessages).includes(message));
    });

    it('asks before a terminal command, and remembers the answer for the rest of the session', async () => {
        const session = await newSession();
        const observed = observe(runtime.client, controllerId, session.id);

        try {
            await runtime.call('POST', `/htp/sessions/${session.id}/messages`, {
                workspacePath: workspace.root,
                content: 'Run it [mock:command]',
            });
            const approval = await observed.waitFor((event) => event.type === 'tool_approval_required', {
                label: 'approval request',
            });

            assert.equal(approval.toolName, 'execute_command');
            assert.equal(
                (await sessionClient(session.id).approveTool(approval.toolCallId, true, { alwaysAllowCategory: true }))
                    .ok,
                true,
            );
            const end = await observed.waitFor((event) => event.type === 'agent_end', { label: 'turn end' });
            assert.equal(end.reason, 'complete');
        } finally {
            observed.close();
        }

        assert.match(await assistantText(session.id), /hello from the agent shell/);

        const again = await turn(session, 'Run it again [mock:command]');
        assert.equal(
            again.events.some((event) => event.type === 'tool_approval_required'),
            false,
            'the category was allowed for this session',
        );
        assert.deepEqual(toolsRun(again.events), ['call-command:ok']);
    });

    it('asks about each external file operation even with Allow All enabled', async () => {
        const path = join(realpathSync(userHome), 'external-note.txt');
        const open = await runtime.call('POST', '/htp/workspaces/open', { path: workspace.root });
        const session = await newSession({ permissions: 'allow-all' });
        const client = runtime.client.getAgentController(open.controllerId).session(session.id);

        async function externalTurn(operation, target, approved, beforeApproval, expectedError) {
            const observed = observe(runtime.client, open.controllerId, session.id);

            try {
                await runtime.call('POST', `/htp/sessions/${session.id}/messages`, {
                    workspacePath: workspace.root,
                    content: `[mock:external-${operation}] ${target}`,
                });
                const approval = await observed.waitFor((event) => event.type === 'tool_approval_required', {
                    label: `external ${operation} approval`,
                });

                assert.equal(approval.toolName, `${operation}_external_file`);
                assert.equal(approval.args.path, target);
                beforeApproval?.();
                assert.equal((await client.approveTool(approval.toolCallId, approved)).ok, true);
                await observed.waitFor((event) => event.type === 'agent_end', { label: 'external file turn end' });

                if (expectedError) {
                    const result = observed.events.find((event) => event.type === 'tool_end' && event.isError);
                    assert.ok(result, 'the external-file operation must fail after approval');
                    assert.match(JSON.stringify(result.result), expectedError);
                }

                return toolsRun(observed.events);
            } finally {
                observed.close();
            }
        }

        await externalTurn('write', path, false, () => assert.equal(existsSync(path), false));
        assert.equal(existsSync(path), false);
        assert.deepEqual(await externalTurn('write', path, true), ['call-external-write:ok']);
        assert.equal(readFileSync(path, 'utf8'), 'external-file fixture');
        assert.deepEqual(
            await externalTurn('edit', path, true, () => {
                assert.equal(readFileSync(path, 'utf8'), 'external-file fixture');
            }),
            ['call-external-edit:ok'],
        );
        assert.equal(readFileSync(path, 'utf8'), 'edited external-file fixture');
        assert.doesNotMatch(await assistantText(session.id, client), /edited external-file fixture/);
        assert.deepEqual(await externalTurn('read', path, true), ['call-external-read:ok']);
        assert.match(await assistantText(session.id, client), /edited external-file fixture/);

        const link = join(realpathSync(userHome), 'external-link.txt');
        symlinkSync(path, link);
        assert.deepEqual(await externalTurn('write', link, true), ['call-external-write:error']);
        assert.equal(readFileSync(path, 'utf8'), 'edited external-file fixture');
        const inside = join(realpathSync(workspace.root), 'src', 'external-tool-must-not-edit.txt');
        writeFileSync(inside, 'external-file fixture');

        for (const [operation, nativeTool] of [
            ['read', 'view'],
            ['write', 'write_file'],
            ['edit', 'edit_file'],
        ]) {
            const guidance = new RegExp(
                `Use the workspace file tool \`${nativeTool}\` with workspace-relative path .*src/external-tool-must-not-edit.txt`,
                'u',
            );

            assert.deepEqual(await externalTurn(operation, inside, true, undefined, guidance), [
                `call-external-${operation}:error`,
            ]);
        }

        assert.equal(readFileSync(inside, 'utf8'), 'external-file fixture');
        const absent = join(realpathSync(workspace.root), 'missing-external-parent', 'never.txt');
        assert.deepEqual(
            await externalTurn(
                'write',
                absent,
                true,
                undefined,
                /Use the workspace file tool `write_file` with workspace-relative path .*missing-external-parent\/never.txt/u,
            ),
            ['call-external-write:error'],
        );
        assert.equal(existsSync(absent), false);

        const readOnlyFolder = join(realpathSync(userHome), 'read-only');
        const readOnlyFile = join(readOnlyFolder, 'note.txt');
        mkdirSync(readOnlyFolder);
        writeFileSync(readOnlyFile, 'read-only fixture');
        await runtime.call('PUT', '/htp/settings', {
            externalFolderGrants: [
                { workspacePath: realpathSync(workspace.root), path: readOnlyFolder, access: 'read' },
            ],
        });

        try {
            assert.deepEqual(await externalTurn('write', readOnlyFile, true), ['call-external-write:error']);
            assert.equal(readFileSync(readOnlyFile, 'utf8'), 'read-only fixture');
            const { temporaryDirectoryPath } = await runtime.call('GET', '/htp/settings');
            assert.equal(temporaryDirectoryPath, realpathSync(tmpdir()));
            assert.equal(
                (
                    await runtime.call(
                        'PUT',
                        '/htp/settings',
                        {
                            allowTemporaryDirectoryAccess: true,
                            expectedTemporaryDirectory: readOnlyFolder,
                        },
                        { raw: true },
                    )
                ).status,
                409,
            );
            await runtime.call('PUT', '/htp/settings', {
                allowTemporaryDirectoryAccess: true,
                expectedTemporaryDirectory: temporaryDirectoryPath,
            });
            assert.deepEqual(await externalTurn('write', readOnlyFile, true), ['call-external-write:ok']);
            assert.equal(readFileSync(readOnlyFile, 'utf8'), 'external-file fixture');
            assert.deepEqual(await externalTurn('edit', readOnlyFile, true), ['call-external-edit:ok']);
            assert.equal(readFileSync(readOnlyFile, 'utf8'), 'edited external-file fixture');

            await runtime.call('PUT', '/htp/settings', { allowTemporaryDirectoryAccess: false });
            writeFileSync(readOnlyFile, 'external-file fixture');
            assert.deepEqual(await externalTurn('edit', readOnlyFile, true), ['call-external-edit:error']);
            assert.equal(readFileSync(readOnlyFile, 'utf8'), 'external-file fixture');
            writeFileSync(readOnlyFile, 'read-only fixture');
            assert.deepEqual(await externalTurn('write', readOnlyFile, true), ['call-external-write:error']);
            assert.equal(readFileSync(readOnlyFile, 'utf8'), 'read-only fixture');
        } finally {
            await runtime.call('PUT', '/htp/settings', {
                allowTemporaryDirectoryAccess: false,
                externalFolderGrants: [],
            });
        }
    });

    it('stops for a question, and continues with the answer', async () => {
        const session = await newSession();
        const observed = observe(runtime.client, controllerId, session.id);

        try {
            await runtime.call('POST', `/htp/sessions/${session.id}/messages`, {
                workspacePath: workspace.root,
                content: 'Ask me [mock:ask]',
            });
            const suspended = await observed.waitFor((event) => event.type === 'tool_suspended', { label: 'question' });
            assert.equal(suspended.toolName, 'ask_user');
            assert.equal(suspended.suspendPayload.question, 'Which accent should the mock theme use?');
            const waiting = await observed.waitFor((event) => event.type === 'agent_end', {
                label: 'the run to pause',
            });

            assert.equal(waiting.reason, 'suspended');
            await sessionClient(session.id).respondToToolSuspension(suspended.toolCallId, 'Cyan');
            const end = await observed.waitFor((event) => event.type === 'agent_end' && event !== waiting, {
                label: 'the resumed run',
            });

            assert.equal(end.reason, 'complete');
        } finally {
            observed.close();
        }

        assert.match(
            await assistantText(session.id),
            /User answered: Cyan/,
            'the answer the user gave reaches the model',
        );
    });

    it('keeps the Ask mode read-only', async () => {
        rmSync(file('mock-note.md'));
        const session = await newSession({ modeId: 'ask' });
        await turn(session, 'Take a note [mock:write]');
        assert.equal(existsSync(file('mock-note.md')), false, 'Ask mode has no tool that writes');
        assert.equal((await sessionClient(session.id).state()).modeId, 'ask');
        assert.equal(
            (await runtime.call('GET', '/htp/sessions?all=1')).find((entry) => entry.id === session.id).modeId,
            'ask',
        );
    });

    it('lets Plan mode write nothing but the plan, and hands over to Agent mode once the plan is approved', async () => {
        rmSync(file('mock-note.md'), { force: true });
        const session = await newSession({ modeId: 'plan' });
        const observed = observe(runtime.client, controllerId, session.id);

        try {
            await runtime.call('POST', `/htp/sessions/${session.id}/messages`, {
                workspacePath: workspace.root,
                content: 'Plan it [mock:plan]',
            });
            const suspended = await observed.waitFor((event) => event.type === 'tool_suspended', {
                label: 'plan review',
            });

            assert.equal(suspended.toolName, 'submit_plan');
            assert.equal(suspended.suspendPayload.path, '.htp/plans/mock-plan.md');
            const waiting = await observed.waitFor((event) => event.type === 'agent_end', {
                label: 'the run to pause',
            });

            assert.equal(waiting.reason, 'suspended');
            assert.deepEqual(toolsRun(observed.events), ['call-plan:ok']);
            const plan = await runtime.call(
                'GET',
                `/htp/sessions/${session.id}/plan?workspace=${encode(workspace.root)}&path=${encode('.htp/plans/mock-plan.md')}`,
            );

            assert.equal(plan.path, file('.htp/plans/mock-plan.md'));
            assert.match(plan.plan, /## Steps/);
            assert.equal(
                (await sessionClient(session.id).state()).modeId,
                'plan',
                'nothing changes while the plan waits',
            );
            await sessionClient(session.id).respondToToolSuspension(suspended.toolCallId, { action: 'approved' });
            const end = await observed.waitFor((event) => event.type === 'agent_end' && event !== waiting, {
                label: 'the run after approval',
            });

            assert.equal(end.reason, 'complete');
        } finally {
            observed.close();
        }

        assert.equal(
            (await sessionClient(session.id).state()).modeId,
            'build',
            'an approved plan is carried out in Agent mode',
        );
        assert.match(await assistantText(session.id), /plan review answered/i);
        const outside = await runtime.call(
            'GET',
            `/htp/sessions/${session.id}/plan?workspace=${encode(workspace.root)}&path=${encode('../outside.md')}`,
            undefined,
            { raw: true },
        );

        assert.equal(outside.status, 404, 'the plan route serves files inside the workspace only');

        const attempt = await turn(await newSession({ modeId: 'plan' }), 'Take a note [mock:write]');
        assert.deepEqual(
            toolsRun(attempt.events),
            ['call-write:error'],
            'Plan mode has no tool that writes other files',
        );
        assert.equal(existsSync(file('mock-note.md')), false);
    });

    it('runs a custom agent with the tools and the model its file names', async () => {
        const session = await runtime.call('POST', '/htp/sessions', {
            workspacePath: workspace.root,
            modeId: 'agent:reviewer',
        });
        const state = await sessionClient(session.id).state();
        assert.equal(state.modeId, 'agent:reviewer');
        assert.equal(
            state.modelId,
            ALTERNATE,
            'a session that names no model runs the agent on the one its file names',
        );
        const pinned = await newSession({ modeId: 'agent:reviewer' });
        assert.equal((await sessionClient(pinned.id).state()).modelId, SCRIPTED, 'a model chosen for the session wins');
        const prompt = await turn(
            pinned,
            '[mock:prompt-count] "Prefer concise answers." "Run `npm test` after changes." "Report actionable findings."',
        );

        assert.match(prompt.text, /"Prefer concise answers\.": 1\b/);
        assert.match(prompt.text, /"Run `npm test` after changes\.": 1\b/);
        assert.match(prompt.text, /"Report actionable findings\.": 1\b/);
    });

    it('refuses an automation that has no name, prompt or schedule', async () => {
        for (const request of [
            { prompt: 'Look', cron: '0 * * * *' },
            { name: 'Check', cron: '0 * * * *' },
            { name: 'Check', prompt: 'Look' },
            { name: 'Check', prompt: 'Look', cron: 'not a schedule' },
        ]) {
            const rejected = await runtime.call('POST', '/htp/automations', request, { raw: true });
            assert.equal(rejected.status, 400, JSON.stringify(request));
            assert.ok(
                typeof rejected.body.error === 'string' && rejected.body.error.length > 0,
                JSON.stringify(rejected.body),
            );
        }

        assert.equal((await runtime.call('GET', '/htp/automations')).length, 0);
    });

    it('creates an automation that posts into its own session, runs it on demand and deletes it', async () => {
        const automation = await runtime.call('POST', '/htp/automations', {
            name: 'Hourly check',
            prompt: 'Check in [mock:files]',
            cron: '0 * * * *',
            workspacePath: workspace.root,
            modelId: SCRIPTED,
        });

        assert.equal(automation.status, 'active');
        assert.ok(automation.threadId);
        assert.ok(Date.parse(automation.nextRunAt) > Date.now(), 'an active schedule says when it fires next');
        assert.equal(automation.lastRunAt, undefined, 'nothing has run yet');
        assert.equal((await runtime.call('GET', '/htp/automations')).length, 1);
        assert.equal(
            (await runtime.call('GET', '/htp/sessions?all=1')).find((entry) => entry.id === automation.threadId)?.title,
            'Hourly check',
        );

        const observed = observe(runtime.client, controllerId, automation.threadId);

        try {
            await runtime.call('POST', `/htp/automations/${automation.id}/run`);
            const end = await observed.waitFor((event) => event.type === 'agent_end', {
                label: 'automation run',
                timeoutMs: 30000,
            });

            assert.equal(end.reason, 'complete');
        } finally {
            observed.close();
        }

        assert.match(await assistantText(automation.threadId), /I listed the workspace root/);
        const ran = (await runtime.call('GET', '/htp/automations'))[0];
        assert.ok(Date.parse(ran.lastRunAt) <= Date.now(), 'a run on demand is recorded');

        await runtime.call('POST', `/htp/automations/${automation.id}/pause`);
        assert.equal((await runtime.call('GET', '/htp/automations'))[0].status, 'paused');
        await runtime.call('POST', `/htp/automations/${automation.id}/resume`);
        assert.equal((await runtime.call('GET', '/htp/automations'))[0].status, 'active');
        await runtime.call('DELETE', `/htp/automations/${automation.id}`);
        assert.equal((await runtime.call('GET', '/htp/automations')).length, 0);
        assert.equal(
            (await runtime.call('GET', '/htp/sessions?all=1')).find((entry) => entry.id === automation.threadId).done,
            true,
        );
    });

    it('serves files only inside the folders it may open', async () => {
        const inside = await runtime.call('GET', `/htp/fs/read?path=${encode(file('README.md'))}`);
        assert.equal(inside.content, '# Sample\n');
        const tree = await runtime.call('GET', `/htp/fs/tree?path=${encode(workspace.root)}`);
        assert.deepEqual(
            tree.map((entry) => entry.name),
            [
                '.agents',
                '.claude',
                '.github',
                '.htp',
                'src',
                '.env',
                '.gitignore',
                '.mcp.json',
                'AGENTS.md',
                'app.ts',
                'lsp-started.txt',
                'mcp-server.cjs',
                'notes.txt',
                'README.md',
                'sample.marker',
                'write-marker.cjs',
            ],
            'node_modules and .git are hidden and folders sort first',
        );
        const outside = await runtime.call('GET', `/htp/fs/read?path=${encode('/etc/hostname')}`, undefined, {
            raw: true,
        });

        assert.equal(outside.status, 403);
        const personal = await runtime.call(
            'GET',
            `/htp/fs/read?path=${encode(join(userHome, '.copilot', 'copilot-instructions.md'))}`,
        );

        assert.equal(personal.content, 'Prefer concise answers.\n');
    });

    it('Explorer routes protect registered workspace aliases and return pre-mutation editor remapping', async () => {
        const outside = mkdtempSync(join(userHome, 'explorer-alias-'));
        const source = join(outside, 'pkg');
        const tree = join(outside, 'tree');
        const link = join(tree, 'explorer-alias');
        const canonicalRoot = realpathSync(outside);
        const canonicalSource = join(canonicalRoot, 'pkg');
        mkdirSync(tree);
        mkdirSync(source);
        writeFileSync(join(source, 'keep.ts'), 'KEEP_REGISTERED_WORKSPACE');
        symlinkSync(outside, link, 'dir');

        try {
            await runtime.call('POST', '/htp/workspaces/open', { path: tree, trusted: false });
            await runtime.call('POST', '/htp/workspaces/open', { path: source, trusted: false });

            for (const operation of ['rename', 'delete']) {
                const response = await runtime.call(
                    'POST',
                    `/htp/fs/${operation}`,
                    { path: join(link, 'pkg'), newPath: join(link, 'renamed') },
                    { raw: true },
                );

                assert.equal(response.status, 409);
                assert.match(response.body.error, /Close open workspaces/);
                assert.equal(readFileSync(join(source, 'keep.ts'), 'utf8'), 'KEEP_REGISTERED_WORKSPACE');
                assert.equal(existsSync(join(outside, 'renamed')), false);
            }

            await runtime.call('POST', '/htp/workspaces/close', { path: canonicalSource });
            const tab = { id: 'real-path-tab', path: join(canonicalSource, 'keep.ts'), workspacePath: canonicalRoot };
            const renamed = await runtime.call('POST', '/htp/fs/rename', {
                path: join(link, 'pkg'),
                newPath: join(link, 'renamed'),
                tabs: [tab],
            });

            assert.deepEqual(renamed.affectedTabs, [
                {
                    id: tab.id,
                    previousPath: tab.path,
                    path: join(canonicalRoot, 'renamed/keep.ts'),
                    relativePath: 'renamed/keep.ts',
                },
            ]);
            const deleted = await runtime.call('POST', '/htp/fs/delete', {
                path: join(link, 'renamed'),
                tabs: [{ ...tab, path: join(canonicalRoot, 'renamed/keep.ts') }],
            });

            assert.deepEqual(deleted.affectedTabs, [
                { id: tab.id, previousPath: join(canonicalRoot, 'renamed/keep.ts') },
            ]);
            assert.equal(existsSync(join(outside, 'renamed')), false);
        } finally {
            await runtime.call('POST', '/htp/workspaces/close', { path: canonicalSource });
            await runtime.call('POST', '/htp/workspaces/close', { path: realpathSync(tree) });
            rmSync(link, { force: true });
            rmSync(outside, { recursive: true, force: true });
        }
    });

    it('answers language-server queries with the bundled TypeScript server', async () => {
        const types = readFileSync(file('src/types.ts'), 'utf8');
        const result = await runtime.call('POST', '/htp/lsp/query', {
            kind: 'diagnostics',
            workspacePath: workspace.root,
            path: 'src/types.ts',
            content: types,
        });

        assert.equal(result.kind, 'diagnostics', JSON.stringify(result));
        assert.ok(
            result.diagnostics.some((diagnostic) => diagnostic.severity === 'error' && diagnostic.line === 1),
            JSON.stringify(result.diagnostics),
        );

        workspace.write('src/use.ts', "import { label } from './types';\nexport const shown = label;\n");
        const use = readFileSync(file('src/use.ts'), 'utf8');
        const position = { workspacePath: workspace.root, path: 'src/use.ts', content: use, line: 2, character: 23 };
        const hover = await runtime.call('POST', '/htp/lsp/query', { kind: 'hover', ...position });
        assert.equal(hover.kind, 'hover', JSON.stringify(hover));
        assert.match(hover.hover, /label/);
        const definition = await runtime.call('POST', '/htp/lsp/query', { kind: 'definition', ...position });
        assert.equal(definition.kind, 'definition', JSON.stringify(definition));
        assert.equal(definition.locations[0]?.path, file('src/types.ts'));
        assert.equal(definition.locations[0]?.line, 1);
    });

    it('rejects creation in a missing parent when parent creation is disabled', async () => {
        const parent = file('missing-explorer-parent');
        const response = await runtime.call(
            'POST',
            '/htp/fs/create',
            { path: join(parent, 'entry.txt'), type: 'file', createParents: false },
            { raw: true },
        );

        assert.equal(response.status, 404);
        assert.equal(existsSync(parent), false);
    });

    it('refreshes native global and workspace customizations with the correct scope and trust', async () => {
        const root = mkdtempSync(join(tmpdir(), 'htp-native-customizations-'));
        const global = runtime.dataDir;
        const skill = '---\nname: native-skill\ndescription: A native skill\n---\nReview the changes.\n';
        const agent = (name) => `---\nname: ${name}\ndescription: Reviews code\n---\nReview the changes.\n`;
        const hooks = JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: 'true' }] } });
        const lsp = (command) =>
            JSON.stringify({ lspServers: { native: { command, fileExtensions: { '.fixture': 'fixture' } } } });
        const create = (base, relative, content) =>
            runtime.call(
                'POST',
                '/htp/fs/create',
                { path: join(base, relative), type: 'file', content },
                { raw: true },
            );
        const createdGlobalFiles = [];

        try {
            await runtime.call('POST', '/htp/workspaces/open', { path: root, trusted: false });

            for (const [base, relative, content] of [
                [global, 'AGENTS.md', '# Global directions\n'],
                [
                    global,
                    'instructions/nested/global.instructions.md',
                    "---\napplyTo: '**'\n---\nFollow global conventions.\n",
                ],
                [global, 'skills/native-skill/SKILL.md', skill],
                [global, 'agents/native-reviewer.agent.md', agent('native-reviewer')],
                [global, 'hooks/global.json', hooks],
                [global, 'lsp-config.json', lsp('global-lsp')],
                [
                    global,
                    'mcp-config.json',
                    JSON.stringify({ mcpServers: { native: { command: 'false', disabled: true } } }),
                ],
                [root, '.htp/instructions/nested/workspace.instructions.md', 'Follow workspace conventions.\n'],
                [root, '.htp/skills/native-skill/SKILL.md', skill],
                [root, '.htp/agents/native-reviewer.agent.md', agent('native-reviewer')],
                [root, '.agents/agents/codex-reviewer.md', agent('codex-reviewer')],
                [root, '.htp/hooks/workspace.json', hooks],
                [root, '.github/lsp.json', lsp('copilot-lsp')],
                [root, '.htp/lsp.json', lsp('workspace-lsp')],
            ]) {
                assert.equal((await create(base, relative, content)).status, 200, relative);

                if (base === global) {
                    createdGlobalFiles.push(join(base, relative));
                }
            }

            assert.equal((await create(global, 'AGENTS.md', 'overwrite')).status, 409);
            assert.equal(readFileSync(join(global, 'AGENTS.md'), 'utf8'), '# Global directions\n');

            const refreshedQuick = await runtime.call(
                'POST',
                '/htp/workspaces/refresh',
                { force: false },
                { raw: true },
            );

            assert.equal(refreshedQuick.status, 200, JSON.stringify(refreshedQuick.body));
            // The MCP config watcher may already have refreshed Quick Chat.
            const unchanged = await runtime.call('POST', '/htp/workspaces/refresh', { force: false });
            assert.equal(unchanged.rebuilt, false);
            const quick = await runtime.call('GET', '/htp/customizations');
            assert.deepEqual(
                quick.instructions
                    .filter((entry) => entry.path.startsWith(global))
                    .map((entry) => [entry.path, entry.activation]),
                [
                    [join(global, 'AGENTS.md'), 'always'],
                    [join(global, 'instructions/nested/global.instructions.md'), 'matching'],
                ],
            );
            assert.equal(quick.agents.find((entry) => entry.name === 'native-reviewer')?.scope, 'user');
            assert.equal(quick.skills.find((entry) => entry.name === 'native-skill')?.shadowed, false);
            assert.equal(quick.lspServers.find((entry) => entry.name === 'native')?.command, 'global-lsp');
            assert.equal(
                quick.mcpServers.find((entry) => entry.name === 'native')?.sourceFile,
                join(global, 'mcp-config.json'),
            );
            assert.equal(
                quick.hooks.find((entry) => entry.sourceFile === join(global, 'hooks/global.json'))?.enabled,
                true,
            );

            const refreshedWorkspace = await runtime.call(
                'POST',
                '/htp/workspaces/refresh',
                { path: root },
                { raw: true },
            );

            assert.equal(refreshedWorkspace.status, 200, JSON.stringify(refreshedWorkspace.body));
            const scoped = await runtime.call('GET', `/htp/customizations?workspace=${encode(root)}`);
            assert.equal(
                scoped.instructions.find(
                    (entry) => entry.path === join(root, '.htp/instructions/nested/workspace.instructions.md'),
                )?.scope,
                'workspace',
            );
            assert.equal(
                scoped.skills.find((entry) => entry.name === 'native-skill' && entry.scope === 'user')?.shadowed,
                true,
            );
            assert.equal(
                scoped.agents.find((entry) => entry.name === 'native-reviewer')?.path,
                join(root, '.htp/agents/native-reviewer.agent.md'),
            );
            assert.equal(scoped.agents.find((entry) => entry.name === 'codex-reviewer')?.scope, 'workspace');
            const server = scoped.lspServers.find((entry) => entry.name === 'native');
            assert.equal(server?.command, 'workspace-lsp');
            assert.match(server?.error, /trust/i);
            const hook = scoped.hooks.find((entry) => entry.sourceFile === join(root, '.htp/hooks/workspace.json'));
            assert.equal(hook?.enabled, false);
            assert.match(hook?.error, /trust/i);
        } finally {
            await runtime.call('POST', '/htp/workspaces/close', { path: root });
            rmSync(root, { recursive: true, force: true });

            for (const path of createdGlobalFiles) {
                rmSync(path, { force: true });
            }

            await runtime.call('POST', '/htp/workspaces/refresh', {});
        }
    });

    it('refreshes idle workspaces and Quick Chat while another workspace waits for approval', async () => {
        const root = mkdtempSync(join(tmpdir(), 'htp-independent-refresh-'));
        const busyRoot = mkdtempSync(join(tmpdir(), 'htp-busy-workspace-'));
        const instructions = join(root, 'AGENTS.md');
        const create = () =>
            runtime.call('POST', '/htp/sessions', { workspacePath: root, modelId: SCRIPTED }, { raw: true });
        let observed;
        let busyClient;
        let approval;

        try {
            writeFileSync(instructions, 'Original workspace guidance.\n');
            const target = await runtime.call('POST', '/htp/workspaces/open', { path: root });
            const busy = await runtime.call('POST', '/htp/workspaces/open', { path: busyRoot });
            const idle = await create();
            assert.equal(idle.status, 200);
            const session = await runtime.call('POST', '/htp/sessions', {
                workspacePath: busyRoot,
                modelId: SCRIPTED,
                permissions: 'manual',
            });

            busyClient = runtime.client.getAgentController(busy.controllerId).session(session.id);
            observed = observe(runtime.client, busy.controllerId, session.id);
            await runtime.call('POST', `/htp/sessions/${session.id}/messages`, {
                workspacePath: busyRoot,
                content: 'Wait for approval [mock:command]',
            });
            approval = await observed.waitFor((event) => event.type === 'tool_approval_required');

            writeFileSync(instructions, 'Updated workspace guidance.\n');
            const created = await create();
            assert.equal(created.status, 200, JSON.stringify(created.body));
            const prompt = '[mock:prompt-count] "Original workspace guidance." "Updated workspace guidance."';

            for (const id of [created.body.id, idle.body.id]) {
                const stream = observe(runtime.client, target.controllerId, id);

                try {
                    const sent = await runtime.call(
                        'POST',
                        `/htp/sessions/${id}/messages`,
                        { workspacePath: root, content: prompt },
                        { raw: true },
                    );

                    assert.equal(sent.status, 200, JSON.stringify(sent.body));
                    assert.equal((await stream.waitFor((event) => event.type === 'agent_end')).reason, 'complete');
                    const text = await assistantText(
                        id,
                        runtime.client.getAgentController(target.controllerId).session(id),
                    );

                    assert.match(text, /"Updated workspace guidance\.": 1\b/);
                    assert.match(text, /"Original workspace guidance\.": 0\b/);
                } finally {
                    stream.close();
                }
            }

            const quick = await runtime.call('POST', '/htp/workspaces/refresh', { force: true }, { raw: true });
            assert.equal(quick.status, 200, JSON.stringify(quick.body));
            assert.equal(quick.body.rebuilt, true);
            const quickSession = await runtime.call('POST', '/htp/sessions', { modelId: SCRIPTED }, { raw: true });
            assert.equal(quickSession.status, 200, JSON.stringify(quickSession.body));
            assert.equal(quickSession.body.workspacePath, undefined);
            assert.equal(
                observed.events.some((event) => event.type === 'agent_end'),
                false,
            );
            assert.equal((await busyClient.approveTool(approval.toolCallId, false)).ok, true);
            approval = undefined;
            assert.equal((await observed.waitFor((event) => event.type === 'agent_end')).reason, 'complete');
        } finally {
            if (approval) {
                await busyClient.approveTool(approval.toolCallId, false);
                await observed.waitFor((event) => event.type === 'agent_end');
            }

            observed?.close();

            for (const path of [root, busyRoot]) {
                await runtime.call('POST', '/htp/workspaces/close', { path });
                rmSync(path, { recursive: true, force: true });
            }
        }
    });

    it('rejects new sessions and idle turns until a deleted agent definition is refreshed', async () => {
        const root = mkdtempSync(join(tmpdir(), 'htp-agent-refresh-'));
        const local = join(root, '.github', 'agents', 'refresh-fixture.agent.md');
        const global = join(runtime.dataDir, 'agents', 'refresh-fixture.agent.md');
        const agent = (instructions) =>
            `---\nname: refresh-fixture\ndescription: Refresh fixture\n---\n${instructions}\n`;
        const request = { workspacePath: root, modeId: 'agent:refresh-fixture', modelId: SCRIPTED };
        const create = () => runtime.call('POST', '/htp/sessions', request, { raw: true });
        const send = (id, content) =>
            runtime.call('POST', `/htp/sessions/${id}/messages`, { workspacePath: root, content }, { raw: true });
        const prompt = '[mock:prompt-count] "Local fixture instructions" "Global fixture instructions"';
        const conflict = {
            status: 409,
            body: { error: 'Workspace customizations have changed. Wait for active sessions to finish and try again.' },
        };
        let observed;

        try {
            mkdirSync(join(root, '.github', 'agents'), { recursive: true });
            mkdirSync(join(runtime.dataDir, 'agents'), { recursive: true });
            writeFileSync(local, agent('Local fixture instructions'));
            writeFileSync(global, agent('Global fixture instructions'));
            const { controllerId: fixtureController } = await runtime.call('POST', '/htp/workspaces/open', {
                path: root,
            });
            const client = (id) => runtime.client.getAgentController(fixtureController).session(id);
            const answer = async (id) => {
                const stream = observe(runtime.client, fixtureController, id);

                try {
                    assert.equal((await send(id, prompt)).status, 200);
                    const end = await stream.waitFor((event) => event.type === 'agent_end');
                    assert.equal(end.reason, 'complete');

                    return assistantText(id, client(id));
                } finally {
                    stream.close();
                }
            };
            const first = await create();
            assert.equal(first.status, 200);
            assert.match(await answer(first.body.id), /"Local fixture instructions": 1\b/);
            const idle = await create();
            assert.equal(idle.status, 200);

            observed = observe(runtime.client, fixtureController, first.body.id);
            assert.equal((await send(first.body.id, '[mock:slow]')).status, 200);
            await observed.waitFor((event) => event.type === 'message_update' && event.event.type === 'text-delta');
            rmSync(local);
            assert.deepEqual(await create(), conflict);
            assert.deepEqual(await send(idle.body.id, prompt), conflict);
            const sessions = await runtime.call('GET', `/htp/sessions?workspace=${encode(root)}`);
            assert.deepEqual(sessions.map(({ id }) => id).sort(), [first.body.id, idle.body.id].sort());
            assert.equal((await observed.waitFor((event) => event.type === 'agent_end')).reason, 'complete');

            const refreshed = await create();
            assert.equal(refreshed.status, 200);
            assert.equal(refreshed.body.modeId, 'agent:refresh-fixture');
            const text = await answer(refreshed.body.id);
            assert.match(text, /"Global fixture instructions": 1\b/);
            assert.match(text, /"Local fixture instructions": 0\b/);
        } finally {
            observed?.close();
            await runtime.call('POST', '/htp/workspaces/close', { path: root });
            rmSync(root, { recursive: true, force: true });
            rmSync(global, { force: true });
        }
    });
});
