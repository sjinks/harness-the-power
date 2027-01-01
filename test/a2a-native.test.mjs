import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { z } from 'zod';
import { A2aService } from '../dist/runtime/integrations/a2a/service.js';
import { RunStatusJournal } from '../dist/runtime/run-status.js';

const { Request } = globalThis;

test('native Session bus and durable HtP journal support synchronous subscription, suspension, resume and final output', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'htp-a2a-native-'));
    const storage = new LibSQLStore({ id: 'a2a-native', url: ':memory:' });
    const memory = new Memory({ storage, options: { semanticRecall: false } });
    // No model call: controlled native events isolate SDK bus and strict metadata persistence contracts.
    const controller = new AgentController({
        includeDefaultGateways: false,
        id: 'a2a-native',
        storage,
        memory,
        stateSchema: z.object({}),
        modes: [{ id: 'build', defaultModelId: 'openai/gpt-4.1' }],
        agent: new Agent({
            id: 'a2a-native-agent',
            name: 'Fixture',
            instructions: 'Fixture',
            model: 'openai/gpt-4.1',
            memory,
        }),
    });
    const errors = [];
    const journal = new RunStatusJournal((error) => errors.push(error));
    const workspace = { path: dir, name: 'Native fixture', trusted: true, resourceId: 'native-workspace' };
    let live;
    let observedBeforeSend = false;
    let service;
    const subscriptions = [];
    t.after(async () => {
        try {
            await service?.close();

            for (const unsubscribe of subscriptions) {
                unsubscribe();
            }

            await controller.destroy();
            await storage.close();
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });
    await controller.init();
    const workspaces = {
        find: (path) => (path === dir ? workspace : undefined),
        createSession: async () => {
            const id = randomUUID();
            live = await controller.createSession({ id, resourceId: workspace.resourceId, threadId: id });
            subscriptions.push(live.subscribe((event) => journal.event(live, event)));

            return { id, workspacePath: dir };
        },
        sendMessage: async (_path, _id, _content, beforeSend) => {
            assert.equal(beforeSend.beforeDispatch(live, 1), undefined);
            await journal.begin(live);
            live.run.setRunId({ runId: 'native-fixture-run' });
            live.emit({ type: 'agent_start' });
            // This event is emitted inside send, before its promise resolves.
            live.emit({ type: 'agent_end', reason: 'suspended' });
            observedBeforeSend = true;
        },
        runStatus: async () => journal.read(live),
    };

    service = await A2aService.create({ workspaces, dataDir: dir });
    await service.publish({ id: 'native', workspacePath: dir, name: 'Native fixture' });
    await service.configure({ enabled: true, requireAuthentication: false });
    const rpc = async (method, params) =>
        (
            await service.handle(
                new Request('http://127.0.0.1:8123/api/a2a/native', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
                }),
            )
        ).json();
    const accepted = await rpc('message/send', {
        message: {
            kind: 'message',
            messageId: 'native-message',
            role: 'user',
            parts: [{ kind: 'text', text: 'Fixture task' }],
        },
    });

    assert.equal(observedBeforeSend, true);
    assert.equal(accepted.result.status.state, 'input-required');
    assert.equal((await journal.read(live)).current.state, 'suspended');
    live.emit({ type: 'agent_start' });
    live.emit({
        type: 'message_start',
        message: { id: 'assistant-final', role: 'assistant', createdAt: new Date(), content: { format: 2, parts: [] } },
    });
    live.emit({ type: 'message_update', id: 'assistant-final', event: { type: 'text-delta', delta: 'Native ' } });
    live.emit({ type: 'message_update', id: 'assistant-final', event: { type: 'text-delta', delta: 'result.' } });
    live.emit({ type: 'message_end', id: 'assistant-final' });
    live.emit({ type: 'agent_end', reason: 'complete' });
    const saved = await rpc('tasks/get', { id: accepted.result.id });
    assert.equal(saved.result.status.state, 'completed');
    assert.deepEqual(saved.result.artifacts[0].parts, [{ kind: 'text', text: 'Native result.' }]);
    assert.equal((await journal.read(live)).current.state, 'complete');
    live.emit({ type: 'agent_end', reason: 'aborted' });
    assert.deepEqual((await rpc('tasks/get', { id: accepted.result.id })).result, saved.result);
    assert.deepEqual(errors, []);
});
