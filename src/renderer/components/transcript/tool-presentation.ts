import type { MastraMessagePart } from '@mastra/client-js';
import { truncate } from '../../lib/format';

const TOOL_ICONS: Record<string, string> = {
    view: 'file-text',
    read_file: 'file-text',
    find_files: 'folder-open',
    list_files: 'folder-open',
    search_content: 'search',
    grep: 'search',
    write_file: 'edit',
    edit_file: 'edit',
    delete_path: 'delete',
    file_info: 'info',
    file_stat: 'info',
    execute_command: 'terminal',
    get_process_output: 'terminal',
    kill_process: 'stop',
    lsp_inspect: 'bug',
    lsp_diagnostics: 'bug',
    skill: 'zap',
    skill_read: 'zap',
    skill_search: 'zap',
    ask_user: 'help',
    submit_plan: 'file-text',
    subagent: 'users',
    task_write: 'check',
    task_update: 'check',
    task_complete: 'check',
    task_check: 'check',
    apply_patch: 'edit',
    execute_typescript: 'code',
};

export type Invocation = Extract<MastraMessagePart, { type: 'tool-invocation' }>['toolInvocation'];

export function toolCallIdOf(invocation: Partial<Invocation>): string {
    return invocation.toolCallId ?? '';
}

export function delegationArgs(invocation: Invocation): { agentType: string; task: string } | undefined {
    const args = invocation.args as { agentType?: unknown; task?: unknown } | undefined;

    if (invocation.toolName === 'subagent' && typeof args?.agentType === 'string') {
        return { agentType: args.agentType, task: typeof args.task === 'string' ? args.task : '' };
    }

    return undefined;
}

export function toolIcon(name: string): string {
    return TOOL_ICONS[name] ?? (name.includes('_') ? 'api' : 'code');
}

export function textOf(value: unknown): string {
    if (value === undefined || value === null) {
        return '';
    }

    if (typeof value === 'string') {
        return value;
    }

    if (typeof value === 'object') {
        const record = value as Record<string, unknown>;

        for (const key of ['content', 'output', 'text', 'message', 'stdout', 'error']) {
            if (typeof record[key] === 'string') {
                return record[key];
            }
        }
    }

    return JSON.stringify(value, null, 2);
}

/** One-line summary of a tool call: the path, command or query it is about. */
export function toolSummary(toolName: string, args: unknown): string {
    const record = typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {};

    if (typeof record.command === 'string') {
        return truncate(record.command, 140);
    }

    if (typeof record.patch === 'string') {
        const files = record.patch
            .split('\n')
            .filter((line) => line.startsWith('*** '))
            .slice(0, 4);

        return files.map((line) => line.replace(/^\*\*\* (Add|Update|Delete) File: /u, '$1 ')).join(', ');
    }

    for (const key of ['path', 'file', 'filePath', 'name', 'skillName', 'agentType', 'pattern', 'query', 'question']) {
        if (typeof record[key] === 'string') {
            return truncate(record[key], 140);
        }
    }

    if (Array.isArray(record.paths)) {
        return truncate(record.paths.join(', '), 140);
    }

    if (typeof record.task === 'string') {
        return truncate(record.task, 140);
    }

    return '';
}

export function statusLabel(
    state: Invocation['state'],
    isError?: boolean,
): { label: string; running: boolean; failed: boolean } {
    switch (state) {
        case 'partial-call':
            return { label: 'Preparing', running: true, failed: false };
        case 'call':
            return { label: 'Running', running: true, failed: false };
        case 'approval-requested':
            return { label: 'Waiting for approval', running: true, failed: false };
        case 'approval-responded':
            return { label: 'Running', running: true, failed: false };
        case 'output-denied':
            return { label: 'Skipped', running: false, failed: false };
        case 'output-error':
            return { label: 'Failed', running: false, failed: true };
        default:
            return { label: isError ? 'Failed' : 'Done', running: false, failed: Boolean(isError) };
    }
}
