import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ReadableStream } from 'node:stream/web';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { GOAL_STATE_TYPE } from '@mastra/core/tools';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { CompletionEvidence, COMPLETION_EVIDENCE_TOOL } from '../dist/runtime/completion-evidence.js';
import { GoalProgress, GoalProgressProcessor, GOAL_EVIDENCE_MESSAGES, digest } from '../dist/runtime/goal-progress.js';
import { FORKED_SUBAGENT } from '../dist/runtime/subagent-depth.js';

const THREAD = 'completion-thread';
const goal = {
    id: 'completion-goal',
    objective: 'Verify the requested change',
    status: 'active',
    runsUsed: 0,
    startedAt: 1,
    updatedAt: 1,
};
const request = () => new RequestContext([['controller', { threadId: THREAD }]]);
const reference = (result, overrides = {}) => ({
    id: randomUUID(),
    toolCallId: 'check',
    messageId: 'record',
    toolName: 'execute_command',
    outcome: 'returned',
    resultDigest: digest(result),
    observedAt: 1,
    laterMutationAttempt: false,
    ...overrides,
});
const message = (result, overrides = {}) => ({
    id: 'record',
    threadId: THREAD,
    role: 'assistant',
    createdAt: new Date(),
    content: {
        format: 2,
        parts: [
            {
                type: 'tool-invocation',
                toolInvocation: { toolCallId: 'check', toolName: 'execute_command', args: {}, state: 'result', result },
            },
        ],
    },
    ...overrides,
});

function fixture(refs, messages = [], options = {}) {
    const checkpoint = {
        goalKey: 'goal-key',
        goalStatus: 'active',
        criteria: [],
        observations: refs,
        omittedCriteria: 0,
        ...options.checkpoint,
    };
    const calls = [];
    const storage = {
        getStore: async (type) => {
            assert.equal(type, 'memory');
            if (options.unavailable) throw new Error('Unavailable');

            return {
                listMessagesById: async ({ messageIds }) => {
                    calls.push(messageIds);

                    return { messages: messages.filter((item) => messageIds.includes(item.id)) };
                },
                listMessages: async (args) => {
                    calls.push(args);

                    return { messages, hasMore: options.hasMore ?? false };
                },
            };
        },
    };
    const resolver = new CompletionEvidence(storage, { read: async () => checkpoint });

    return { resolver, checkpoint, calls };
}

test('matches recorded provenance but does not certify unrelated passing checks or arbitrary shell text', async () => {
    for (const [result, classification] of [
        [{ exitCode: 0, stdout: 'Unrelated component checks passed' }, 'exited_zero'],
        [{ exitCode: 2, stderr: 'Verification failed' }, 'reported_failure'],
        [{ success: false }, 'reported_failure'],
        ['All tests passed. Exit code: 0', 'unclassified'],
        ['Exit code: 1', 'unclassified'],
    ]) {
        const ref = reference(result);
        const f = fixture([ref], [message(result)]);
        const summary = await f.resolver.summary(THREAD);
        assert.equal(summary.references[0].integrity, 'matched');
        assert.equal(summary.references[0].classification, classification);
    }

    const result = 'failed';
    const record = message(result);
    record.content.parts[0].toolInvocation.isError = true;
    assert.equal(
        (await fixture([reference(result)], [record]).resolver.summary(THREAD)).references[0].classification,
        'reported_failure',
    );
});

test('rejects missing, altered, cross-thread, wrong-name, and ambiguous recorded results without leaking them', async () => {
    const result = { exitCode: 0 };
    const duplicate = message(result);
    duplicate.content.parts.push(duplicate.content.parts[0]);
    const wrongName = message(result);
    wrongName.content.parts[0].toolInvocation.toolName = 'different_tool';

    for (const [messages, integrity] of [
        [[], 'missing'],
        [[message({ exitCode: 1 })], 'mismatched'],
        [[message('foreign secret', { threadId: 'another-thread' })], 'mismatched'],
        [[wrongName], 'mismatched'],
        [[message(result, { role: 'user' })], 'mismatched'],
        [[duplicate], 'ambiguous'],
    ]) {
        const summary = await fixture([reference(result)], messages).resolver.summary(THREAD);
        assert.equal(summary.references[0].integrity, integrity);
        assert.equal(summary.references[0].classification, 'unclassified');
        assert.equal(summary.references[0].resultExcerpt, undefined);
        assert.doesNotMatch(JSON.stringify(summary), /foreign secret/);
    }
});

test('uses scoped live results before archival versions and rejects stale-goal and foreign snapshots', async () => {
    const result = { exitCode: 0, stdout: 'current result' };
    const ref = reference(result, { laterMutationAttempt: true });
    const f = fixture([ref], [message({ exitCode: 1 })]);
    const live = { threadId: THREAD, goalKey: 'goal-key', messages: [message(result, { threadId: undefined })] };
    const summary = await f.resolver.summary(THREAD, live);
    assert.equal(summary.references[0].integrity, 'matched');
    assert.equal(summary.references[0].location, 'live');
    assert.equal(summary.references[0].laterMutationAttempt, true);
    assert.deepEqual(f.calls, []);

    for (const patch of [{ threadId: 'foreign' }, { goalKey: 'old-goal' }]) {
        assert.equal((await f.resolver.summary(THREAD, { ...live, ...patch })).references[0].integrity, 'mismatched');
    }
});

test('bounds legacy fallback and reports unavailable recordings rather than treating them as failed checks', async () => {
    const result = 'unclassified';
    const ref = reference(result, { messageId: undefined });
    const found = fixture([ref], [message(result)], { hasMore: true });
    assert.equal((await found.resolver.summary(THREAD)).references[0].integrity, 'matched');
    assert.equal(found.calls[0].perPage, 100);
    const missing = fixture([ref], [], { hasMore: true });
    assert.equal((await missing.resolver.summary(THREAD)).references[0].integrity, 'not_found_in_window');
    const unavailable = await fixture([reference(result)], [], { unavailable: true }).resolver.summary(THREAD);
    assert.equal(unavailable.references[0].integrity, 'unavailable');
    assert.equal(unavailable.references[0].classification, 'unclassified');
});

test('bounds summaries, preserves planning claims, and discards a superseded goal', async () => {
    const refs = Array.from({ length: 30 }, () => reference('output'));
    const f = fixture(refs, [], {
        checkpoint: {
            criteria: Array.from({ length: 20 }, (_, i) => ({
                id: `task-${i}`,
                content: 'c'.repeat(1000),
                status: 'completed',
                required: false,
                blocker: 'missing measurement',
                evidence: [refs[i]],
            })),
        },
    });
    const summary = await f.resolver.summary(THREAD);
    assert.equal(summary.criteria.length, 12);
    assert.equal(summary.references.length, 16);
    assert.equal(summary.omittedCriteria, 8);
    assert.equal(summary.omittedReferences, 14);
    assert.ok(
        summary.unassignedEvidenceIds.includes(refs.at(-1).id),
        'old linked evidence must not crowd out recent unassigned results',
    );
    assert.equal(summary.criteria[0].statusClaim, 'completed');
    assert.equal(summary.criteria[0].requiredClaim, false);
    assert.equal(summary.criteria[0].blockerClaim, 'missing measurement');
    let reads = 0;
    const resolver = new CompletionEvidence(
        { getStore: async () => undefined },
        { read: async () => ({ ...f.checkpoint, goalKey: reads++ ? 'new-goal' : 'goal-key' }) },
    );

    assert.equal((await resolver.summary(THREAD)).state, 'superseded');
});

test('judge inspection is a read-only scoped snapshot and has no subagent or unscoped access', async () => {
    const f = fixture([]);
    const context = request();
    context.set(GOAL_EVIDENCE_MESSAGES, { threadId: THREAD, goalKey: 'goal-key', messages: [] });
    const tools = await f.resolver.tools(context);
    const count = f.calls.length;
    assert.equal((await tools[COMPLETION_EVIDENCE_TOOL].execute({})).state, 'ready');
    assert.equal(f.calls.length, count, 'executing the snapshot must not reread storage');
    assert.equal(context.get(GOAL_EVIDENCE_MESSAGES), undefined);
    context.set(FORKED_SUBAGENT, true);
    assert.deepEqual(await f.resolver.tools(context), {});
    assert.deepEqual(await f.resolver.tools(new RequestContext()), {});
});

for (const scenario of ['text-only goal', 'live verification', 'failed verification recovery']) {
    const withTool = scenario !== 'text-only goal';
    const recovery = scenario === 'failed verification recovery';
    test(`native default judge receives completion evidence (${scenario})`, async (t) => {
        const storage = new LibSQLStore({ id: randomUUID(), url: ':memory:' });
        await storage.init();
        const memory = new Memory({ storage });
        await memory.createThread({ threadId: THREAD, resourceId: 'completion-resource' });
        const state = await storage.getStore('threadState');
        await state.setState({ threadId: THREAD, type: GOAL_STATE_TYPE, value: goal });
        const progress = new GoalProgress(storage);
        const processor = new GoalProgressProcessor(progress);
        const evidence = new CompletionEvidence(storage, progress);
        let workerCalls = 0;
        let checks = 0;
        const workerPrompts = [];
        const judges = [];
        const answer = (content, finishReason = 'stop') => ({
            content,
            finishReason,
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            warnings: [],
        });
        const worker = new MastraLanguageModelV2Mock({
            doGenerate: async (args) => {
                workerPrompts.push(JSON.stringify(args.prompt));
                if (withTool && workerCalls++ % 2 === 0)
                    return answer(
                        [
                            {
                                type: 'tool-call',
                                toolCallId: `check-${workerCalls}`,
                                toolName: 'execute_command',
                                input: '{}',
                            },
                        ],
                        'tool-calls',
                    );

                return answer([{ type: 'text', text: 'Requested work is complete.' }]);
            },
        });
        const judgeAnswer = async (args) => {
            judges.push(args);
            assert.ok(judges.length <= 2, 'judge must not loop');
            const tool = args.tools?.find((item) => item.name === COMPLETION_EVIDENCE_TOOL);
            assert.ok(tool, 'the existing native judge must receive the snapshot tool');
            const snapshot = JSON.parse(tool.description.split('\n').at(-1));
            assert.equal(snapshot.state, 'ready');
            if (withTool) {
                assert.equal(snapshot.references[0].integrity, 'matched');
                assert.equal(
                    snapshot.references[0].location,
                    'live',
                    'the judge must receive the current tool transcript before relying on archived messages',
                );
                assert.equal(
                    snapshot.references[0].classification,
                    recovery && judges.length === 1 ? 'reported_failure' : 'exited_zero',
                );
            } else assert.deepEqual(snapshot.references, []);

            return answer([
                {
                    type: 'text',
                    text: JSON.stringify({
                        decision: recovery && judges.length === 1 ? 'continue' : 'done',
                        reason:
                            recovery && judges.length === 1
                                ? 'Fix the failed verification and rerun the relevant check.'
                                : 'The actual requested outcome is satisfied.',
                    }),
                },
            ]);
        };
        const judge = new MastraLanguageModelV2Mock({
            doGenerate: judgeAnswer,
            doStream: async (args) => {
                const result = await judgeAnswer(args);

                return {
                    stream: new ReadableStream({
                        start(controller) {
                            controller.enqueue({ type: 'stream-start', warnings: [] });
                            controller.enqueue({ type: 'text-start', id: 'verdict' });
                            controller.enqueue({ type: 'text-delta', id: 'verdict', delta: result.content[0].text });
                            controller.enqueue({ type: 'text-end', id: 'verdict' });
                            controller.enqueue({ type: 'finish', finishReason: 'stop', usage: result.usage });
                            controller.close();
                        },
                    }),
                };
            },
        });
        const agent = new Agent({
            id: 'completion-agent',
            name: 'Completion agent',
            instructions: 'Complete the request.',
            model: worker,
            memory,
            goal: { judge, maxRuns: 2, tools: ({ requestContext }) => evidence.tools(requestContext) },
            tools: {
                execute_command: {
                    description: 'Fixture verification',
                    inputSchema: { jsonSchema: { type: 'object', properties: {} } },
                    execute: async () => ({
                        exitCode: recovery && checks++ === 0 ? 1 : 0,
                        stdout: 'Requested change verification',
                    }),
                },
            },
            inputProcessors: [processor],
            outputProcessors: [processor],
        });
        const mastra = new Mastra({ storage, agents: { agent } });
        const runId = randomUUID();
        t.after(async () => {
            const workflows = await storage.getStore('workflows');
            const deadline = performance.now() + 5_000;

            while (await workflows.getWorkflowRunById({ workflowName: 'agentic-loop', runId })) {
                assert.ok(performance.now() < deadline, 'native workflow cleanup must settle');
                await delay(10);
            }

            await mastra.shutdown();
            await storage.close();
        });
        await agent.generate('Complete the request', {
            runId,
            maxSteps: 5,
            requestContext: request(),
            memory: { thread: THREAD, resource: 'completion-resource' },
        });
        assert.equal(judges.length, recovery ? 2 : 1);
        if (recovery)
            assert.ok(
                workerPrompts.some((prompt) =>
                    prompt.includes('Fix the failed verification and rerun the relevant check.'),
                ),
            );
        assert.equal((await state.getState({ threadId: THREAD, type: GOAL_STATE_TYPE })).status, 'done');
        if (withTool)
            assert.ok(
                (await progress.read(THREAD)).observations[0].messageId,
                'new observations include a durable message locator',
            );
    });
}
