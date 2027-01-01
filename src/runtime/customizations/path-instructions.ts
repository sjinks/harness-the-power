import type { ProcessInputStepArgs } from '@mastra/core/processors';
import { type InstructionSet, type LoadedInstruction, globMatches, toWorkspaceRelative } from './instructions.js';

const REMINDER_TYPE = 'htp-path-instructions';

/** Tool arguments that name a file the agent just worked with. */
const PATH_FIELDS = ['path', 'file', 'filePath', 'target', 'targetPath', 'dest', 'destination'];

/**
 * Tools that read or change a particular file. Searching and listing do not count: Copilot applies a pattern's
 * instructions when the agent works with a matching file, not when it merely lists a folder.
 */
const FILE_TOOLS = new Set([
    'view',
    'read_file',
    'write_file',
    'edit_file',
    'delete_path',
    'file_info',
    'lsp_inspect',
    'apply_patch',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function parseArgs(args: unknown): Record<string, unknown> | undefined {
    if (isRecord(args)) {
        return args;
    }

    if (typeof args !== 'string') {
        return undefined;
    }

    try {
        const parsed: unknown = JSON.parse(args);

        return isRecord(parsed) ? parsed : undefined;
    } catch {
        return undefined;
    }
}

function patchPaths(patch: string): string[] {
    return patch
        .split('\n')
        .filter((line) => /^\*\*\* (Add|Update|Delete) File: /u.test(line))
        .map((line) => line.replace(/^\*\*\* (Add|Update|Delete) File: /u, ''));
}

/** Files touched by completed tool calls, newest first. */
function touchedFiles(messages: { content: { parts?: unknown } }[]): string[] {
    const files: string[] = [];

    for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
        const parts: unknown = messages[messageIndex]?.content?.parts;

        if (!Array.isArray(parts)) {
            continue;
        }

        for (let index = parts.length - 1; index >= 0; index -= 1) {
            const part: unknown = parts[index];

            if (!isRecord(part) || part.type !== 'tool-invocation') {
                continue;
            }

            const invocation = part.toolInvocation;

            if (
                !isRecord(invocation) ||
                invocation.state !== 'result' ||
                typeof invocation.toolName !== 'string' ||
                !FILE_TOOLS.has(invocation.toolName)
            ) {
                continue;
            }

            const args = parseArgs(invocation.args);

            if (!args) {
                continue;
            }

            if (typeof args.patch === 'string') {
                files.push(...patchPaths(args.patch));
            }

            for (const field of PATH_FIELDS) {
                if (typeof args[field] === 'string') {
                    files.push(args[field]);
                }
            }
        }
    }

    return files;
}

function injectedPaths(messages: { content?: { metadata?: unknown } }[]): Set<string> {
    const paths = new Set<string>();

    for (const message of messages) {
        const reminder = message.content?.metadata;

        if (!isRecord(reminder)) {
            continue;
        }

        const marker = isRecord(reminder.systemReminder) ? reminder.systemReminder : undefined;

        if (marker?.type === REMINDER_TYPE && typeof marker.path === 'string') {
            paths.add(marker.path);
        }
    }

    return paths;
}

function renderReminder(instruction: LoadedInstruction, touched: string): string {
    const path = instruction.relativePath;
    const globs = instruction.applyTo!.map((glob) => `\`${glob}\``).join(', ');

    return `Instructions from \`${path}\` apply to \`${touched}\`, which you just worked with. Follow them for files matching ${globs}:\n\n${instruction.content}`;
}

/**
 * Input processor that brings in `applyTo`-scoped instruction files (`.instructions.md`, Claude rules) when the
 * agent first touches a matching file, mirroring Copilot's path-specific instructions. The reminder is persisted
 * as a reactive signal, the same mechanism Mastra's `AgentsMDInjector` uses for nested `AGENTS.md` files.
 */
export class PathInstructionsInjector {
    public static readonly supportsAsyncInstructionReaders = true;
    public readonly id = 'htp-path-instructions';
    public readonly name = 'Path instructions injector';
    public readonly processorIndex = 20;

    public constructor(
        private readonly current: () => { instructions: InstructionSet; workspaceRoot: string } | undefined,
    ) {}

    public async processInputStep(args: ProcessInputStepArgs): Promise<ProcessInputStepArgs['messageList']> {
        const { messageList } = args;
        const scope = this.current();

        if (!scope || scope.instructions.matching.length === 0) {
            return messageList;
        }

        const messages = messageList.get.all.db() as { content: { parts?: unknown; metadata?: unknown } }[];
        const injected = injectedPaths(messages);

        for (const file of touchedFiles(messages).reverse()) {
            const touched = toWorkspaceRelative(scope.workspaceRoot, file);

            if (touched === undefined) {
                continue;
            }

            for (const instruction of scope.instructions.matching) {
                const globs = instruction.applyTo ?? [];

                if (injected.has(instruction.path) || !globs.some((glob) => globMatches(glob, touched))) {
                    continue;
                }

                injected.add(instruction.path);
                await args.sendSignal?.({
                    type: 'reactive',
                    tagName: 'system-reminder',
                    contents: renderReminder(instruction, touched),
                    attributes: { type: REMINDER_TYPE, path: instruction.path },
                    metadata: { systemReminder: { type: REMINDER_TYPE, path: instruction.path } },
                });
            }
        }

        return messageList;
    }
}
