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
import { TASK_COMPLETION_GUIDANCE } from './prompts/progress.js';

const TASK_WRITES = new Set<string>([TOOL.taskWrite, TOOL.taskUpdate, TOOL.taskComplete]);
interface CompletionState {
    userId?: string;
    touched: boolean;
    reviewed: boolean;
}
type OutputStepInput = Omit<ProcessOutputStepArgs, 'retryCount'> & { retryCount?: number | null };

/** A one-shot review of fresh unfinished task claims, not a second goal judge or an unconditional continuation loop. */
export class TaskCompletionProcessor implements Processor {
    public readonly id = 'htp-task-completion';

    private stateOf({ state, messages }: Pick<ProcessInputStepArgs, 'state' | 'messages'>): CompletionState {
        state.completion ??= { touched: false, reviewed: false };
        const current = state.completion as CompletionState;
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

    public processInputStep(args: ProcessInputStepArgs) {
        this.stateOf(args);

        return args.messageList;
    }

    public processToolResult(args: ProcessToolResultArgs) {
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

    public processOutputStep(args: OutputStepInput) {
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
                ...TASK_COMPLETION_GUIDANCE,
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
