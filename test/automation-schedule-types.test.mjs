import assert from 'node:assert/strict';
import test from 'node:test';
import { AUTOMATION_WORKFLOW_ID, AutomationService } from '../dist/runtime/automations.js';

const timestamp = Date.parse('2026-01-01T00:00:00.000Z');
const workflow = {
    id: 'workflow_fixture',
    workflowId: AUTOMATION_WORKFLOW_ID,
    status: 'active',
    createdAt: timestamp,
    updatedAt: timestamp,
    nextFireAt: timestamp + 60_000,
    inputData: { threadId: 'thread', prompt: 'Check status', workspacePath: '/fixture' },
    metadata: { name: 'Check' },
};

test('the schedule projection uses workflow rows and safely handles legacy missing or malformed input', async () => {
    const service = new AutomationService(
        {
            schedules: {
                list: async ({ status }) =>
                    status === 'active'
                        ? [
                              workflow,
                              { ...workflow, id: 'legacy', inputData: null },
                              { ...workflow, id: 'malformed', inputData: { ...workflow.inputData, prompt: 123 } },
                              { id: 'agent_fixture', agentId: 'agent' },
                              { ...workflow, id: 'other', workflowId: 'other-workflow' },
                          ]
                        : [],
            },
        },
        {},
        {},
    );

    const view = await service.list();

    assert.deepEqual(
        view.map(({ id }) => id),
        ['workflow_fixture', 'legacy', 'malformed'],
    );
    assert.equal(view[0].prompt, 'Check status');
    assert.equal(view[0].threadId, 'thread');
    assert.equal(view[0].workspacePath, '/fixture');
    assert.equal(view[0].nextRunAt, '2026-01-01T00:01:00.000Z');
    assert.equal(view[1].prompt, '');
    assert.equal(view[2].prompt, '');
    assert.equal(view[2].threadId, 'thread');
    assert.equal(view[2].workspacePath, '/fixture');
});

test('deleting a schedule with malformed workspace input does not mark a different session done', async () => {
    const deleted = [];
    const marked = [];
    const service = new AutomationService(
        {
            schedules: {
                get: async (id) => {
                    if (id === 'valid') {
                        return workflow;
                    }

                    if (id === 'bad-prompt') {
                        return { ...workflow, inputData: { ...workflow.inputData, prompt: 123 } };
                    }

                    return { ...workflow, inputData: { threadId: 'thread', workspacePath: 123 } };
                },
                delete: async (id) => deleted.push(id),
            },
        },
        {
            markDone: async (...args) => marked.push(args),
        },
        {},
    );

    await service.remove('valid');
    await service.remove('malformed');
    await service.remove('bad-prompt');

    assert.deepEqual(deleted, ['valid', 'malformed', 'bad-prompt']);
    assert.deepEqual(marked, [
        ['/fixture', 'thread', true],
        ['/fixture', 'thread', true],
    ]);
});
