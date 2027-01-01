// End-to-end tests of Code Mode: one tool through which the agent writes a TypeScript program that combines the
// reading tools. It is off until the setting turns it on, and a program is confined to the tools of its run.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspace } from './helpers/fixture.mjs';
import { delay, observe, startRuntime } from './helpers/runtime.mjs';

const SCRIPTED = 'mock/scripted';
const TOOL = 'execute_typescript';
const NOT_OFFERED = 'The execute_typescript tool is not offered to me.';

describe('code mode', () => {
    let runtime;
    let workspace;
    let controllerId;
    let userHome;

    before(async () => {
        userHome = mkdtempSync(join(tmpdir(), 'htp-test-home-'));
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
            rmSync(dir, { recursive: true, force: true });
        }
    });

    const newSession = (extra = {}) =>
        runtime.call('POST', '/htp/sessions', { workspacePath: workspace.root, modelId: SCRIPTED, ...extra });

    /** Sends one message and resolves with the assistant's text and the turn's events once the turn has ended. */
    async function turn(session, content, options = {}) {
        const observed = observe(runtime.client, controllerId, session.id);

        try {
            await runtime.call('POST', `/htp/sessions/${session.id}/messages`, {
                workspacePath: workspace.root,
                content,
                ...options,
            });
            const event = await observed.waitFor(
                (candidate) => candidate.type === 'agent_end' || candidate.type === 'error',
                { label: 'turn end' },
            );

            assert.notEqual(event.type, 'error', `the turn failed: ${JSON.stringify(event.error)}`);
        } finally {
            observed.close();
        }

        const page = await runtime.client.getAgentController(controllerId).session(session.id).listMessages(session.id);
        const text = (Array.isArray(page) ? page : page.messages)
            .filter((message) => message.role === 'assistant')
            .flatMap((message) => (message.content.parts ?? []).map((part) => part.text ?? ''))
            .join('\n');

        return { text: text.trim(), events: observed.events };
    }

    /** The tool of a mode as the Tools tab lists it; `undefined` when the mode does not have it. */
    const listedTool = async (modeId, name) => {
        const { toolListing } = await runtime.call(
            'GET',
            `/htp/customizations?workspace=${encodeURIComponent(workspace.root)}`,
        );

        return toolListing.modes.find((mode) => mode.modeId === modeId)?.tools.find((tool) => tool.name === name);
    };

    /** Switches Code Mode on or off, and waits until the tools are listed for it. */
    async function setCodeMode(on) {
        await runtime.call('PUT', '/htp/settings', { codeMode: on });

        for (const start = performance.now(); ; await delay(200)) {
            if ((typeof (await listedTool('build', TOOL)) === 'object') === on) {
                return;
            }

            if (performance.now() - start > 20000) {
                throw new Error(`Code Mode did not turn ${on ? 'on' : 'off'}`);
            }
        }
    }

    it('is off until the setting turns it on', async () => {
        assert.equal((await runtime.call('GET', '/htp/settings')).codeMode, false);
        const off = await turn(await newSession(), '[mock:code]');
        assert.equal(off.text, `The program answered: ${NOT_OFFERED}`);
        assert.equal(await listedTool('build', TOOL), undefined);

        // The setting is switched, not set to anything else.
        const refused = await runtime.call('PUT', '/htp/settings', { codeMode: 'yes' }, { raw: true });
        assert.equal(refused.status, 400);
        assert.match(JSON.stringify(refused.body), /Code Mode/u);
        assert.equal((await runtime.call('GET', '/htp/settings')).codeMode, false);

        await setCodeMode(true);
        const on = await turn(await newSession(), '[mock:code]');
        assert.match(
            on.text,
            /^The program answered: ran, and returned \{"first":"src\/feature\/feature\.ts \(26 bytes\)/,
        );
        assert.match(on.text, /; it logged: two calls made$/);
    });

    it('lists the tool for the modes that read, as one that needs no approval', async () => {
        for (const modeId of ['build', 'ask', 'plan', 'review']) {
            const tool = await listedTool(modeId, TOOL);
            assert.ok(tool, `${modeId} has the tool`);
            assert.deepEqual(
                { source: tool.source, category: tool.category, needsApproval: tool.needsApproval },
                { source: 'controller', category: 'read', needsApproval: false },
            );
            // The listing keeps the first line of what the tool says of itself; which functions a program may
            // call is checked below by what runs.
            assert.equal(
                tool.description,
                'Run one TypeScript program that combines the reading tools into a single result.',
            );
        }

        // What a run is offered is what the listing says.
        const listed =
            (await listedTool('ask', TOOL)) && (await turn(await newSession({ modeId: 'ask' }), '[mock:code]'));

        assert.match(listed.text, /^The program answered: ran, and returned/);
        assert.equal(
            listed.events.filter((event) => event.type === 'tool_approval_required').length,
            0,
            'a program asks for no approval',
        );
    });

    it('projects an oversized result, preserves the full history and retrieves omitted details without rerunning', async () => {
        await setCodeMode(true);
        const session = await newSession();
        const { text } = await turn(session, '[mock:code-pages]');
        assert.match(text, /Result characters 11000-\d+ of \d+\. End of result\./);
        assert.match(text, /END_OF_FIXTURE/);
        const page = await runtime.client.getAgentController(controllerId).session(session.id).listMessages(session.id);
        const results = (Array.isArray(page) ? page : page.messages)
            .flatMap((message) => message.content.parts ?? [])
            .filter((part) => part.type === 'tool-invocation' && part.toolInvocation.toolName === TOOL);

        assert.equal(results.length, 2);
        const first = results[0];
        assert.equal(first.toolInvocation.result.result, 'A'.repeat(12000) + 'END_OF_FIXTURE');
        const preview = first.providerMetadata.mastra.modelOutput;
        assert.equal(preview.type, 'text');
        assert.ok(preview.value.length <= 8000);
        assert.doesNotMatch(preview.value, /END_OF_FIXTURE/);
        const subagent = await turn(await newSession(), '[mock:seeker-code-pages]');
        assert.match(subagent.text, /Result characters 11000-\d+ of \d+\. End of result\./);
        assert.match(subagent.text, /END_OF_FIXTURE/);
    });

    it('keeps a program to the tools of its run, and away from the host', async () => {
        const escaped = await turn(await newSession(), '[mock:code-escape]');
        assert.equal(escaped.text, "The program answered: failed with ReferenceError: 'require' is not defined");

        const unknown = await turn(await newSession(), '[mock:code-unknown]');
        assert.equal(
            unknown.text,
            "The program answered: failed with ReferenceError: 'external_write_file' is not defined",
        );
        assert.equal(existsSync(join(workspace.root, 'x.txt')), false, 'nothing was written');

        const invalid = await turn(await newSession(), '[mock:code-invalid]');
        assert.equal(
            invalid.text,
            'The program answered: failed with Error: Invalid input for tool "view": path: Invalid input: expected string, received number',
        );
    });

    it('gives an agent a program that calls only the reading tools its file allows', async () => {
        // The seeker's file names the search tools and Code Mode.
        const within = await turn(await newSession({ modeId: 'agent:seeker' }), '[mock:code-search]');
        assert.match(within.text, /^The program answered: ran, and returned/);
        const outside = await turn(await newSession({ modeId: 'agent:seeker' }), '[mock:code-view]');
        assert.equal(outside.text, "The program answered: failed with ReferenceError: 'external_view' is not defined");

        assert.ok(await listedTool('agent:seeker', TOOL), 'the seeker has the tool');
        // An agent whose file does not name Code Mode has no such tool.
        assert.equal(await listedTool('agent:reviewer', TOOL), undefined);

        // The same for the agent as a subagent.
        const subagentWithin = await turn(await newSession(), '[mock:seeker-code]');
        assert.match(subagentWithin.text, /^The seeker answered: The program answered: ran, and returned/);
        const subagentOutside = await turn(await newSession(), '[mock:seeker-code-view]');
        assert.equal(
            subagentOutside.text,
            "The seeker answered: The program answered: failed with ReferenceError: 'external_view' is not defined",
        );
    });

    it('omits a disabled reading tool from the functions available in Code Mode', async () => {
        await setCodeMode(true);
        const result = await turn(await newSession({ modeId: 'build' }), '[mock:code-view]', {
            disabledTools: ['view'],
        });

        assert.equal(result.text, "The program answered: failed with ReferenceError: 'external_view' is not defined");
    });

    it('is gone again once the setting turns it off', async () => {
        await setCodeMode(false);
        const off = await turn(await newSession(), '[mock:code]');
        assert.equal(off.text, `The program answered: ${NOT_OFFERED}`);
        assert.equal(await listedTool('build', TOOL), undefined);
        assert.equal((await turn(await newSession(), '[mock:seeker-code]')).text.includes('ran, and returned'), false);
    });
});
