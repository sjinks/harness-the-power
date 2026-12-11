import type {
    ProcessInputStepArgs,
    ProcessOutputStepArgs,
    ProcessToolResultArgs,
    Processor,
} from '@mastra/core/processors';
import { getTasksFromRequestContext } from '@mastra/core/tools';
import { GOAL_RECOVERY_CONTEXT } from './goal-progress.js';
import { scopeOf } from './hook-events.js';
import { FORKED_SUBAGENT } from './subagent-depth.js';
import { TOOL } from './tools.js';

const TASK_WRITES = new Set<string>([TOOL.taskWrite, TOOL.taskUpdate, TOOL.taskComplete]);
interface CompletionState {
    userId?: string;
    touched: boolean;
    reviewed: boolean;
}

/** A one-shot review of fresh unfinished task claims, not a second goal judge or an unconditional continuation loop. */
export class TaskCompletionProcessor implements Processor {
    readonly id = 'htp-task-completion';

    private stateOf({ state, messages }: Pick<ProcessInputStepArgs, 'state' | 'messages'>): CompletionState {
        const current = (state.completion ??= { touched: false, reviewed: false }) as CompletionState;
        const user = messages.findLast(
            (message) =>
                message.id !== 'om-continuation' &&
                (message.role === 'user' ||
                    (message.role === 'signal' &&
                        (message.content.metadata?.signal as { type?: string } | undefined)?.type === 'user')),
        );
        if (user && current.userId !== user.id) {
            current.userId = user.id;
            current.touched = false;
            current.reviewed = false;
        }
        return current;
    }

    processInputStep(args: ProcessInputStepArgs) {
        this.stateOf(args);
        return args.messageList;
    }

    processToolResult(args: ProcessToolResultArgs) {
        const state = this.stateOf(args);
        if (
            TASK_WRITES.has(args.toolName) &&
            args.result &&
            typeof args.result === 'object' &&
            'isError' in args.result &&
            args.result.isError === false &&
            getTasksFromRequestContext(args.requestContext)
        ) {
            state.touched = true;
        }
        return args.messageList;
    }

    processOutputStep(args: ProcessOutputStepArgs) {
        const state = this.stateOf(args);
        const scope = scopeOf(args.requestContext);
        if (
            !state.userId ||
            !state.touched ||
            state.reviewed ||
            args.abortSignal?.aborted ||
            scope.signal?.aborted ||
            args.finishReason !== 'stop' ||
            (args.toolCalls?.length ?? 0) > 0 ||
            (args.retryCount ?? 0) > 0 ||
            args.requestContext?.get(GOAL_RECOVERY_CONTEXT) ||
            args.requestContext?.get(FORKED_SUBAGENT) ||
            scope.agent?.type
        ) {
            return args.messageList;
        }
        const tasks = getTasksFromRequestContext(args.requestContext);
        const incomplete = tasks?.filter((task) => task.status !== 'completed');
        if (!incomplete?.length) {
            return args.messageList;
        }
        state.reviewed = true;
        return args.abort(
            [
                'Completion review: tasks updated during this user turn are still open.',
                'Compare the latest user request with the task claims below before ending. Continue the next actionable authorized requirement when it remains undone.',
                'If the user changed scope, the actual request is satisfied, or required work is genuinely blocked, report that accurately. Identify a concrete missing prerequisite or remaining gap when blocked; do not invent work, permissions, verification requirements, or successful results.',
                'Task statuses are planning claims, not proof. Do not mark tasks complete merely to end the run. This review does not renew execution budgets.',
                JSON.stringify({
                    incomplete: incomplete.length,
                    claims: incomplete.slice(0, 8).map((task) => ({
                        id: task.id.slice(0, 128),
                        content: task.content.slice(0, 400),
                        status: task.status,
                    })),
                }),
            ].join('\n'),
            { retry: true, metadata: { code: 'task-completion-review', incompleteTasks: incomplete.length } },
        );
    }
}
