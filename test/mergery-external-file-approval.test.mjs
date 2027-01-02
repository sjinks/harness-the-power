import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { observe, startRuntime } from './helpers/runtime.mjs';

test(
    'Mergery policy refresh retains external host Ask and Deny on an explicitly approved linked session',
    { timeout: 60000 },
    async (t) => {
        const home = await mkdtemp(join(tmpdir(), 'htp-mergery-approval-'));
        const project = join(home, 'project');
        const deniedTarget = join(home, 'denied-external.txt');
        const askTarget = join(home, 'ask-external.txt');
        const manualTarget = join(home, 'manual-external.txt');
        await mkdir(project);
        const runtime = await startRuntime({
            env: { HOME: home, USERPROFILE: home, COPILOT_HOME: join(home, 'copilot') },
        });

        t.after(async () => {
            await runtime.stop();
            await rm(home, { recursive: true, force: true });
        });
        const { path: workspacePath, controllerId } = await runtime.call('POST', '/htp/workspaces/open', {
            path: project,
            trusted: true,
        });

        await runtime.call('PUT', '/htp/settings', { permissionPreset: 'allow-all' });
        const preferences = {
            workspacePath,
            conversationKey: 'a'.repeat(64),
            modelId: 'mock/scripted',
            modeId: 'build',
        };
        const assignment = async (input) => {
            const response = await fetch(runtime.baseUrl + '/htp/mergery/reply', {
                method: 'POST',
                headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
                signal: AbortSignal.timeout(20000),
                body: JSON.stringify({ ...preferences, input }),
            });

            assert.equal(response.status, 200);

            return (await response.text()).trim().split('\n').map(JSON.parse);
        };
        const created = await assignment('Establish linked fixture.');
        assert.equal(created.at(-1).type, 'done', JSON.stringify(created));
        const id = created.find(({ type }) => type === 'session').id;
        const query = '?workspace=' + encodeURIComponent(workspacePath);
        const summary = '/htp/sessions/' + id + query;
        assert.equal((await runtime.call('GET', summary)).externalHostFilesApproved, undefined);
        const approval = await runtime.call('PUT', '/htp/sessions/' + id + '/permissions' + query, {
            preset: 'allow-all',
        });

        assert.equal(approval.externalHostFilesApproved, true);
        const sdk = runtime.client.getAgentController(controllerId).session(id);

        await sdk.setPermissionForTool('write_external_file', 'deny');
        await sdk.setPermissionForTool('read_external_file', 'allow');
        await sdk.setPermissionForTool('execute_command', 'allow');
        const denied = await assignment('[mock:external-write] ' + deniedTarget);
        assert.equal(denied.find(({ type }) => type === 'session').id, id);
        await assert.rejects(
            readFile(deniedTarget),
            { code: 'ENOENT' },
            'Mergery must not discard explicit per-tool Deny and write externally',
        );
        assert.match(denied.at(-1).text ?? '', /write_external_file tool is not offered to me/u);
        const afterDeny = await sdk.getPermissions();

        assert.equal(afterDeny.tools.write_external_file, 'deny');
        assert.equal(afterDeny.tools.read_external_file, undefined);
        assert.equal(afterDeny.tools.execute_command, undefined);

        const denyPrompt = async (target) => {
            const observed = observe(runtime.client, controllerId, id);

            try {
                const turn = assignment('[mock:external-write] ' + target);
                const first = await observed.waitFor(
                    (event) => event.type === 'tool_approval_required' || event.type === 'agent_end',
                );

                assert.equal(first.type, 'tool_approval_required', 'Mergery must retain a required host-file prompt');
                assert.equal(first.toolName, 'write_external_file');
                assert.equal(first.args.path, target);
                assert.equal((await sdk.approveTool(first.toolCallId, false)).ok, true);
                await turn;
                await assert.rejects(readFile(target), { code: 'ENOENT' });
            } finally {
                observed.close();
            }
        };

        await sdk.setPermissionForTool('write_external_file', 'ask');
        await denyPrompt(askTarget);
        assert.equal((await sdk.getPermissions()).tools.write_external_file, 'ask');

        // The connector's global Manual policy still gates the operation even
        // if the linked thread has prior consent and a per-tool allow.
        await runtime.call('PUT', '/htp/settings', { permissionPreset: 'manual' });
        await sdk.setPermissionForTool('write_external_file', 'allow');
        await denyPrompt(manualTarget);
        const manualRules = await sdk.getPermissions();

        assert.equal(manualRules.tools.write_external_file, undefined);
        assert.equal(manualRules.categories.execute, 'ask');
        assert.equal(manualRules.categories.mcp, 'ask');

        assert.equal((await runtime.call('GET', summary)).externalHostFilesApproved, true);
    },
);
