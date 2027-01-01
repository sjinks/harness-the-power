import assert from 'node:assert/strict';
import test from 'node:test';
import { RequestContext } from '@mastra/core/request-context';
import { TASKS_REQUEST_CONTEXT_KEY } from '@mastra/core/tools';
import { TaskCompletionProcessor } from '../dist/runtime/task-completion.js';
import { GOAL_RECOVERY_CONTEXT } from '../dist/runtime/goal-progress.js';
import { FORKED_SUBAGENT } from '../dist/runtime/subagent-depth.js';
import { SUBAGENT_KEY } from '../dist/runtime/hook-events.js';

const task = (status = 'in_progress') => ({
    id: 'fix',
    content: 'Implement the requested fix',
    activeForm: 'Implementing the fix',
    status,
});

function fixture() {
    const processor = new TaskCompletionProcessor();
    const requestContext = new RequestContext();
    const args = {
        state: {},
        requestContext,
        messageList: {},
        retryCount: 0,
        messages: [
            {
                id: 'user-one',
                role: 'user',
                content: { format: 2, parts: [{ type: 'text', text: 'Validate and fix the issue.' }] },
            },
        ],
        abort(reason, options) {
            throw Object.assign(new Error(reason), { options });
        },
    };
    const write = (tasks = [task()], result = { isError: false }) => {
        requestContext.set(TASKS_REQUEST_CONTEXT_KEY, tasks);
        processor.processToolResult({ ...args, toolName: 'task_write', result });
    };
    const stop = (extra = {}) =>
        processor.processOutputStep({ ...args, finishReason: 'stop', toolCalls: [], ...extra });

    processor.processInputStep(args);

    return { processor, args, write, stop };
}

test('a normal stop with fresh open tasks gets one completion review, then a blocker may end normally', () => {
    const f = fixture();
    f.write();
    assert.throws(
        () => f.stop({ text: 'Validated, but no fix implemented.' }),
        (error) => {
            assert.equal(error.options.retry, true);
            assert.equal(error.options.metadata.code, 'task-completion-review');
            assert.match(error.message, /Implement the requested fix/);
            assert.match(error.message, /genuinely blocked/);
            assert.match(error.message, /does not renew execution budgets/);

            return true;
        },
    );
    f.write();
    assert.equal(f.stop({ text: 'Blocked: required credentials are unavailable.' }), f.args.messageList);
});

test('completed, absent, old, failed or malformed task claims do not request a completion retry', () => {
    for (const kind of ['completed', 'absent', 'old', 'failed', 'malformed']) {
        const f = fixture();
        if (kind === 'completed') f.write([task('completed')]);
        if (kind === 'old') f.args.requestContext.set(TASKS_REQUEST_CONTEXT_KEY, [task()]);
        if (kind === 'failed') f.write([task()], { isError: true });
        if (kind === 'malformed') f.write([{ status: 'pending' }]);
        assert.equal(f.stop(), f.args.messageList, kind);
    }
});

test('tool execution, nonnormal finishes, cancellation, nested contexts and goal checks are never retried', () => {
    const cases = [
        { finishReason: 'tool-calls', toolCalls: [{}] },
        { finishReason: 'stop', toolCalls: [{}] },
        ...['length', 'error', 'content-filter', 'other'].map((finishReason) => ({ finishReason })),
        { retryCount: 1 },
        { abortSignal: AbortSignal.abort() },
    ];

    for (const extra of cases) {
        const f = fixture();
        f.write();
        assert.equal(f.stop(extra), f.args.messageList);
    }

    for (const key of [GOAL_RECOVERY_CONTEXT, FORKED_SUBAGENT]) {
        const f = fixture();
        f.write();
        f.args.requestContext.set(key, true);
        assert.equal(f.stop(), f.args.messageList);
    }

    const nested = fixture();
    nested.write();
    nested.args.requestContext.set(SUBAGENT_KEY, { type: 'custom' });
    assert.equal(nested.stop(), nested.args.messageList);
});

test('a genuine new user message needs fresh task updates before another completion review', () => {
    const f = fixture();
    f.write();
    assert.throws(() => f.stop(), /Completion review/);
    f.args.messages.push({ ...f.args.messages[0], id: 'user-two' });
    f.processor.processInputStep(f.args);
    assert.equal(f.stop(), f.args.messageList, 'old task claims do not override a new request');
    f.write();
    assert.throws(() => f.stop(), /Completion review/);
});

test('automatic state and compaction reminders cannot renew the completion-review allowance', () => {
    const f = fixture();
    f.write();
    assert.throws(() => f.stop(), /Completion review/);
    f.args.messages.push(
        { ...f.args.messages[0], id: 'om-continuation' },
        {
            id: 'task-state',
            role: 'signal',
            content: { format: 2, parts: [], metadata: { signal: { type: 'state' } } },
        },
    );
    f.processor.processInputStep(f.args);
    f.write();
    assert.equal(f.stop(), f.args.messageList);
});

test('a custom main-agent mode is reviewed, while a cancelled controller scope is left alone', () => {
    const f = fixture();
    f.args.requestContext.set('controller', { sessionId: 'main', session: { modeId: 'agent:custom' } });
    f.write();
    assert.throws(() => f.stop(), /Completion review/);
    const cancelled = fixture();
    cancelled.args.requestContext.set('controller', { sessionId: 'main', abortSignal: AbortSignal.abort() });
    cancelled.write();
    assert.equal(cancelled.stop(), cancelled.args.messageList);
});
