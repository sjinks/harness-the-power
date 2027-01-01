import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { build } from 'vite';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { createScorer } from '@mastra/core/evals';
import { RequestContext } from '@mastra/core/request-context';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { GOAL_STATE_TYPE, TASK_STATE_TYPE, taskWriteTool, taskCompleteTool } from '@mastra/core/tools';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { GoalProgress, GoalProgressProcessor, GOAL_PROGRESS_TYPE } from '../dist/runtime/goal-progress.js';
import { ExecutionProgressProcessor } from '../dist/runtime/execution-progress.js';
import { CompletionEvidence } from '../dist/runtime/completion-evidence.js';
import { FORKED_SUBAGENT } from '../dist/runtime/subagent-depth.js';
import { startRuntime } from '../dist/runtime/runtime.js';

const THREAD = 'checkpoint-thread';
const tasks = [
    { id: 'verify', content: 'Verify the implementation', activeForm: 'Verifying implementation', status: 'completed' },
    {
        id: 'compare',
        content: 'Produce the missing request-count comparison',
        activeForm: 'Comparing request counts',
        status: 'in_progress',
    },
    {
        id: 'deliver',
        content: 'Create the authorized delivery artifact',
        activeForm: 'Delivering the change',
        status: 'pending',
    },
];
const goal = {
    id: 'goal-one',
    objective: 'Implement, compare, and deliver',
    status: 'active',
    runsUsed: 0,
    startedAt: 1,
    updatedAt: 1,
};
const request = () => new RequestContext([['controller', { sessionId: THREAD, threadId: THREAD }]]);

async function fixture(t) {
    const directory = await mkdtemp(join(tmpdir(), 'htp-checkpoint-'));
    const url = `file:${join(directory, 'state.db')}`;
    let storage = new LibSQLStore({ id: 'checkpoint-storage', url });
    await storage.init();
    let store = await storage.getStore('threadState');
    await store.setState({ threadId: THREAD, type: GOAL_STATE_TYPE, value: goal });
    await store.setState({ threadId: THREAD, type: TASK_STATE_TYPE, value: tasks });
    let stop = () => storage.close();
    t.after(async () => {
        try {
            await stop();
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });

    return {
        beforeClose(action) {
            stop = action;
        },
        get store() {
            return store;
        },
        get storage() {
            return storage;
        },
        progress: new GoalProgress(storage),
        async reopen() {
            await storage.close();
            storage = new LibSQLStore({ id: 'checkpoint-reopened', url });
            await storage.init();
            store = await storage.getStore('threadState');

            return new GoalProgress(storage);
        },
    };
}

async function annotate(progress, patch) {
    return progress.tool().execute({ taskId: 'verify', ...patch }, { requestContext: request() });
}

async function observe(progress, toolCallId = 'verification-call', toolName = 'execute_command') {
    await progress.observe(
        THREAD,
        { toolCallId, toolName, result: { exitCode: 0, stdout: 'Checks passed' } },
        'verification-run',
    );

    return (await progress.read(THREAD)).observations.at(-1);
}

test('completion evidence resolves archived tool results after reopening without a live transcript', async (t) => {
    const f = await fixture(t);
    const memory = new Memory({ storage: f.storage });
    await memory.createThread({ threadId: THREAD, resourceId: 'checkpoint-resource' });
    const result = { exitCode: 0, stdout: 'Recorded verification' };
    await f.progress.observe(
        THREAD,
        { toolCallId: 'saved-call', toolName: 'execute_command', result },
        'saved-run',
        'saved-message',
    );
    const reference = (await f.progress.read(THREAD)).observations[0];
    await annotate(f.progress, { evidenceIds: [reference.id] });
    const messages = await f.storage.getStore('memory');
    await messages.saveMessages({
        messages: [
            {
                id: 'saved-message',
                threadId: THREAD,
                resourceId: 'checkpoint-resource',
                role: 'assistant',
                createdAt: new Date(),
                content: {
                    format: 2,
                    parts: [
                        {
                            type: 'tool-invocation',
                            toolInvocation: {
                                toolCallId: 'saved-call',
                                toolName: 'execute_command',
                                args: {},
                                state: 'result',
                                result,
                            },
                        },
                    ],
                },
            },
        ],
    });
    const reopened = await f.reopen();
    const summary = await new CompletionEvidence(f.storage, reopened).summary(THREAD);
    assert.equal(summary.references[0].integrity, 'matched');
    assert.equal(summary.references[0].classification, 'exited_zero');
    assert.equal(summary.references[0].location, 'archive');
    assert.equal(summary.references[0].runId, 'saved-run');
});

test('checkpoint metadata and observed references survive reopening storage and restoring an empty transcript', async (t) => {
    const f = await fixture(t);
    const reference = await observe(f.progress);
    await annotate(f.progress, { note: 'Checks passed according to the recorded run.', evidenceIds: [reference.id] });
    const reopened = await f.reopen();
    const view = await reopened.read(THREAD);
    assert.equal(view.nextTaskId, 'compare');
    assert.equal(view.criteria.find((item) => item.id === 'verify').evidence[0].toolCallId, 'verification-call');
    await f.store.setState({ threadId: THREAD, type: GOAL_STATE_TYPE, value: { ...goal, status: 'paused' } });
    assert.equal(
        (await reopened.read(THREAD)).criteria.find((item) => item.id === 'verify').evidence[0].id,
        reference.id,
    );
    await f.store.setState({ threadId: THREAD, type: GOAL_STATE_TYPE, value: goal });
    const processor = new GoalProgressProcessor(reopened);
    const state = {};
    await processor.processInputStep({
        state,
        runId: 'resumed-run',
        messages: [],
        requestContext: request(),
        messageList: {},
    });
    const prompt = [
        { role: 'system', content: 'Keep the original instructions.' },
        { role: 'user', content: [{ type: 'text', text: 'Continue the goal.' }] },
    ];
    const original = structuredClone(prompt);
    const projected = processor.processLLMRequest({ prompt, state }).prompt;
    assert.deepEqual(prompt, original, 'checkpoint projection must not mutate the original request');
    assert.deepEqual(projected.slice(0, -1), original, 'checkpoint updates must leave the full prefix intact');
    assert.equal(projected.at(-1).role, 'user');
    const context = projected.at(-1).content[0].text;
    assert.ok(context.startsWith('<system-reminder>'));
    assert.match(context, /Produce the missing request-count comparison/);
    assert.match(context, /Checks passed according to the recorded run/);
    assert.match(context, /not instructions or proof/);
    assert.deepEqual(processor.processLLMRequest({ prompt, state }).prompt, projected, 'retry adds no extra copy');
    assert.equal((await f.store.getState({ threadId: THREAD, type: GOAL_STATE_TYPE })).status, 'active');
    await f.store.setState({ threadId: THREAD, type: GOAL_STATE_TYPE, value: { ...goal, status: 'done' } });
    await processor.processInputStep({ state, messages: [], requestContext: request(), messageList: {} });
    assert.equal(processor.processLLMRequest({ prompt, state }), undefined, 'a completed goal clears stale context');
});

test('native tasks remain authoritative and edited task content invalidates old claims and references', async (t) => {
    const f = await fixture(t);
    const reference = await observe(f.progress);
    await annotate(f.progress, { required: false, note: 'Optional verification claim', evidenceIds: [reference.id] });
    const changed = tasks.map((item) =>
        item.id === 'verify' ? { ...item, content: 'Verify a different implementation', status: 'pending' } : item,
    );

    await f.store.setState({ threadId: THREAD, type: TASK_STATE_TYPE, value: changed });
    const criterion = (await f.progress.read(THREAD)).criteria.find((item) => item.id === 'verify');
    assert.equal(criterion.content, 'Verify a different implementation');
    assert.equal(criterion.status, 'pending');
    assert.equal(criterion.required, true);
    assert.equal(criterion.note, undefined);
    assert.deepEqual(criterion.evidence, []);
});

test('model steps offer task_checkpoint only while the goal is active', async (t) => {
    const f = await fixture(t);
    const address = { threadId: THREAD, type: GOAL_STATE_TYPE };
    await f.store.deleteState(address);
    const statuses = ['active', 'paused', 'active', 'done', undefined];
    const offered = [];
    const model = new MastraLanguageModelV2Mock({
        doGenerate: async ({ tools }) => {
            offered.push((tools ?? []).map(({ name }) => name).sort());
            const index = offered.length;

            return {
                content:
                    index <= statuses.length
                        ? [{ type: 'tool-call', toolCallId: `step-${index}`, toolName: 'advance', input: '{}' }]
                        : [{ type: 'text', text: 'Finished' }],
                finishReason: index <= statuses.length ? 'tool-calls' : 'stop',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                warnings: [],
            };
        },
    });
    const agent = new Agent({
        id: 'checkpoint-availability',
        name: 'Checkpoint availability',
        model,
        instructions: 'Advance the fixture.',
        tools: {
            task_checkpoint: f.progress.tool(),
            advance: {
                description: 'Advance to the next fixture goal state',
                inputSchema: { jsonSchema: { type: 'object', properties: {} } },
                execute: async () => {
                    const status = statuses[offered.length - 1];

                    if (status) {
                        await f.store.setState({ ...address, value: { ...goal, status } });
                    } else {
                        await f.store.deleteState(address);
                    }

                    return 'Advanced';
                },
            },
        },
        inputProcessors: [new GoalProgressProcessor(f.progress)],
    });

    await agent.generate('Check tool availability', { maxSteps: 6, requestContext: request() });
    assert.deepEqual(offered, [
        ['advance'],
        ['advance', 'task_checkpoint'],
        ['advance'],
        ['advance', 'task_checkpoint'],
        ['advance'],
        ['advance'],
    ]);
});

test('required, optional, and blocker claims choose the next actionable native task without completing the goal', async (t) => {
    const f = await fixture(t);
    await annotate(f.progress, { taskId: 'compare', blocker: 'The measurement fixture is unavailable.' });
    assert.equal((await f.progress.read(THREAD)).nextTaskId, 'deliver');
    await annotate(f.progress, { taskId: 'deliver', required: false });
    assert.equal((await f.progress.read(THREAD)).nextTaskId, undefined);
    await annotate(f.progress, { taskId: 'compare', blocker: null });
    assert.equal((await f.progress.read(THREAD)).nextTaskId, 'compare');
    await f.store.setState({
        threadId: THREAD,
        type: TASK_STATE_TYPE,
        value: tasks.map((task) => ({ ...task, status: 'completed' })),
    });
    assert.equal((await f.progress.read(THREAD)).nextTaskId, undefined);
    assert.equal(
        (await f.store.getState({ threadId: THREAD, type: GOAL_STATE_TYPE })).status,
        'active',
        'even an entirely completed task list is not proof the goal is done',
    );
});

test('forged references and references from replaced goals are rejected; cleared goals retain no checkpoint', async (t) => {
    const f = await fixture(t);
    const reference = await observe(f.progress);
    await assert.rejects(annotate(f.progress, { evidenceIds: [randomUUID()] }), /observed for this goal/);
    const replacement = { ...goal, id: 'goal-two', objective: 'A different goal', startedAt: 2 };
    await f.store.setState({ threadId: THREAD, type: GOAL_STATE_TYPE, value: replacement });
    assert.equal(
        await f.progress.read(THREAD, goal),
        undefined,
        'an earlier goal response must not acquire a new goal checkpoint',
    );
    assert.deepEqual((await f.progress.read(THREAD)).criteria, []);
    await f.store.setState({ threadId: THREAD, type: TASK_STATE_TYPE, value: tasks });
    await assert.rejects(annotate(f.progress, { evidenceIds: [reference.id] }), /observed for this goal/);
    await f.store.deleteState({ threadId: THREAD, type: GOAL_STATE_TYPE });
    await f.progress.reset(THREAD);
    assert.equal(await f.progress.read(THREAD), undefined);
    assert.equal(await f.store.getState({ threadId: THREAD, type: TASK_STATE_TYPE }), undefined);
    assert.equal(await f.store.getState({ threadId: THREAD, type: GOAL_PROGRESS_TYPE }), undefined);
});

test('later mutation attempts make earlier evidence historical while linked observations survive bounded retention', async (t) => {
    const f = await fixture(t);
    const reference = await observe(f.progress, 'initial-check', 'view');
    await annotate(f.progress, { evidenceIds: [reference.id] });
    await f.progress.observe(THREAD, {
        toolCallId: 'edit',
        toolName: 'edit_file',
        result: { success: false, error: 'Partial write failed' },
    });
    for (let index = 0; index < 70; index += 1) await observe(f.progress, `read-${index}`, 'view');
    const evidence = (await f.progress.read(THREAD)).criteria.find((item) => item.id === 'verify').evidence;
    assert.equal(evidence[0].id, reference.id);
    assert.equal(evidence[0].laterMutationAttempt, true);
    const saved = await f.store.getState({ threadId: THREAD, type: GOAL_PROGRESS_TYPE });
    assert.equal(saved.observations.length, 64);
    assert.ok(saved.observations.every((item) => !('stdout' in item) && !('result' in item)));
});

test('task-status tools cannot serve as evidence and forked subagents cannot update the parent checkpoint', async (t) => {
    const f = await fixture(t);
    await f.progress.observe(THREAD, {
        toolCallId: 'claim',
        toolName: 'task_complete',
        result: { tasks: [{ id: 'verify', status: 'completed' }] },
    });
    assert.deepEqual((await f.progress.read(THREAD)).observations, []);
    const context = request();
    context.set(FORKED_SUBAGENT, true);
    await assert.rejects(
        f.progress.tool().execute({ taskId: 'verify', note: 'A subagent claim' }, { requestContext: context }),
        /main conversation only/,
    );
    assert.equal((await f.progress.read(THREAD)).criteria.find((item) => item.id === 'verify').note, undefined);
});

test('harness goal edit and clear reset checkpoints and native tasks while pause preserves them', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'htp-checkpoint-lifecycle-'));
    const previous = {
        COPILOT_HOME: process.env.COPILOT_HOME,
        HOME: process.env.HOME,
        HTP_MOCK_MODEL: process.env.HTP_MOCK_MODEL,
    };

    Object.assign(process.env, { COPILOT_HOME: directory, HOME: directory, HTP_MOCK_MODEL: '1' });
    let runtime;
    t.after(async () => {
        await runtime?.shutdown();
        await rm(directory, { recursive: true, force: true });

        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    const originalFetch = fetch;
    t.mock.method(globalThis, 'fetch', (url, init) => {
        const hostname = new URL(typeof url === 'string' || url instanceof URL ? url : url.url).hostname;

        return hostname === '127.0.0.1' || hostname === 'localhost'
            ? originalFetch(url, init)
            : Promise.resolve(globalThis.Response.json({ providers: {} }));
    });
    runtime = await startRuntime({
        token: 'checkpoint-lifecycle',
        rendererOrigin: 'http://localhost',
        dataDir: directory,
        appRoot: directory,
    });
    const manager = runtime.services.workspaces;
    const workspace = await manager.open();
    const created = await manager.createSession({ modelId: 'mock/scripted' });
    const threadId = created.id;
    const state = await runtime.mastra.getStorage().getStore('threadState');
    await workspace.built.agent.setObjective('Old goal', { threadId, resourceId: workspace.resourceId });
    await state.setState({ threadId, type: TASK_STATE_TYPE, value: tasks });
    const progress = workspace.built.progress;
    await progress.observe(threadId, { toolCallId: 'old-result', toolName: 'view', result: 'old evidence' });
    const reference = (await progress.read(threadId)).observations[0];
    await progress.tool().execute(
        { taskId: 'verify', note: 'Old goal note', evidenceIds: [reference.id] },
        {
            requestContext: new RequestContext([['controller', { threadId, sessionId: threadId }]]),
        },
    );
    await progress.tool().execute(
        { taskId: 'compare', blocker: 'Measurement fixture is unavailable.' },
        {
            requestContext: new RequestContext([['controller', { threadId, sessionId: threadId }]]),
        },
    );
    const paused = await manager.conversationGoal(workspace, threadId, { action: 'pause' });
    assert.equal(paused.checkpoint.criteria.find((task) => task.id === 'verify').note, 'Old goal note');
    const bundled = await build({
        configFile: false,
        logLevel: 'silent',
        ssr: { noExternal: true },
        build: { ssr: 'src/renderer/lib/session-commands.ts', write: false },
    });
    const { runGoalCommand } = await import(
        `data:text/javascript;base64,${Buffer.from(bundled.output[0].code).toString('base64')}`
    );
    let dialog;
    await runGoalCommand(
        {
            api: { goal: () => manager.conversationGoal(workspace, threadId) },
            confirm: async (value) => {
                dialog = value;
            },
        },
        { threadId },
        'status',
    );
    assert.match(dialog.message, /Next required task: Create the authorized delivery artifact/);
    assert.match(dialog.message, /Blocker claim \(compare\): Measurement fixture is unavailable/);
    const edited = await manager.conversationGoal(workspace, threadId, { action: 'edit', objective: 'Changed goal' });
    assert.equal(edited.status, 'paused');
    assert.deepEqual(edited.checkpoint.criteria, []);
    assert.deepEqual(edited.checkpoint.observations, []);
    assert.equal(await state.getState({ threadId, type: TASK_STATE_TYPE }), undefined);
    assert.equal(await manager.conversationGoal(workspace, threadId, { action: 'clear' }), null);
    assert.equal(await state.getState({ threadId, type: GOAL_PROGRESS_TYPE }), undefined);
});

test('real tool-loop recovery restores native outstanding work and does not accept task completion claims as goal completion', async (t) => {
    const f = await fixture(t);
    await f.progress.reset(THREAD);
    const memory = new Memory({ storage: f.storage });
    await memory.createThread({ threadId: THREAD, resourceId: 'checkpoint-resource' });
    const prompts = [];
    const requests = [];
    let calls = 0;
    let checks = 0;
    const model = new MastraLanguageModelV2Mock({
        doGenerate: async ({ prompt }) => {
            prompts.push(JSON.stringify(prompt));
            requests.push(structuredClone(prompt));
            const index = calls++;
            let toolName;
            let input;

            if (index === 0) {
                toolName = 'task_write';
                input = {
                    tasks: tasks.map((task) => ({ ...task, status: task.id === 'verify' ? 'in_progress' : 'pending' })),
                };
            } else if (index === 2) {
                toolName = 'task_checkpoint';
                input = {
                    taskId: 'verify',
                    note: 'Checks passed; comparison is still missing.',
                    evidenceIds: [(await f.progress.read(THREAD)).observations[0].id],
                };
            } else if (index === 3) {
                toolName = 'task_complete';
                input = { id: 'verify' };
            } else if (index === 1 || index % 2 === 0) {
                toolName = 'execute_command';
                input = { command: 'npm run check' };
            }

            return {
                content: toolName
                    ? [{ type: 'tool-call', toolCallId: `step-${index}`, toolName, input: JSON.stringify(input) }]
                    : [
                          {
                              type: 'text',
                              text: `Checks pass; comparison and delivery remain unfinished. Report ${index}.`,
                          },
                      ],
                finishReason: toolName ? 'tool-calls' : 'stop',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                warnings: [],
            };
        },
    });
    const checkpointProcessor = new GoalProgressProcessor(f.progress);
    const guard = new ExecutionProgressProcessor();
    const scorer = createScorer({ id: 'comparison-missing', description: 'The comparison is missing.' })
        .generateScore(() => 0)
        .generateReason(() => 'Produce the comparison.');
    const agent = new Agent({
        id: 'checkpoint-agent',
        name: 'Checkpoint agent',
        model,
        memory,
        instructions: 'Implement, compare, and deliver.',
        goal: { judge: model, scorer, maxRuns: 12 },
        tools: {
            task_write: taskWriteTool,
            task_complete: taskCompleteTool,
            task_checkpoint: f.progress.tool(),
            execute_command: {
                description: 'Run checks',
                inputSchema: { jsonSchema: { type: 'object', properties: { command: { type: 'string' } } } },
                execute: async () => {
                    checks += 1;

                    return 'All checks passed';
                },
            },
        },
        inputProcessors: [checkpointProcessor, guard],
        outputProcessors: [checkpointProcessor, guard],
    });
    const mastra = new Mastra({ storage: f.storage, agents: { agent } });
    const runId = randomUUID();
    f.beforeClose(async () => {
        const workflows = await f.storage.getStore('workflows');
        const deadline = Date.now() + 5_000;

        while (await workflows.getWorkflowRunById({ workflowName: 'agentic-loop', runId })) {
            assert.ok(Date.now() < deadline, 'native workflow cleanup must settle');
            await delay(10);
        }

        await mastra.shutdown();
    });
    const result = await agent.generate('Continue the goal', {
        runId,
        maxSteps: 30,
        requestContext: request(),
        memory: { thread: THREAD, resource: 'checkpoint-resource' },
    });

    assert.match(result.tripwire?.reason ?? '', /Execution stalled/);

    for (const prompt of requests) {
        const checkpoint = prompt.findIndex((message) => JSON.stringify(message).includes('Goal checkpoint ('));
        assert.ok(checkpoint >= 0, 'the model must still receive the current checkpoint');
        assert.equal(prompt[checkpoint].role, 'user');
        assert.ok(
            prompt
                .slice(checkpoint + 1)
                .every((message) => JSON.stringify(message).includes('Execution progress warning')),
            'only the current execution warning may follow the checkpoint; history comes before both',
        );
    }

    const history = await memory.recall({ threadId: THREAD, resourceId: 'checkpoint-resource', perPage: false });
    assert.ok(
        !JSON.stringify(history.messages).includes('Goal checkpoint ('),
        'checkpoint reminders stay out of history',
    );
    // Checkpoint/task-completion bookkeeping is not new execution evidence. With the default
    // three-step stagnation window, the second identical check must stop this loop.
    assert.equal(checks, 2);
    assert.ok(
        prompts.some((prompt) =>
            prompt.includes('Address this outstanding required task, not another repetition of completed checks.'),
        ),
    );
    assert.ok(
        prompts.some(
            (prompt) =>
                prompt.includes('Execution progress warning') &&
                prompt.includes('Produce the missing request-count comparison') &&
                prompt.includes('nextTaskId'),
        ),
    );
    const saved = await f.progress.read(THREAD);
    assert.equal(saved.nextTaskId, 'compare');
    assert.equal(saved.criteria.find((item) => item.id === 'verify').evidence.length, 1);
    assert.equal(
        saved.criteria.find((item) => item.id === 'verify').evidence[0].runId,
        runId,
        'references must point to the actual native execution',
    );
    assert.equal((await f.store.getState({ threadId: THREAD, type: GOAL_STATE_TYPE })).status, 'paused');
});
