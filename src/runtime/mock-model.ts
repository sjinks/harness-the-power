import { MastraLanguageModelV2Mock, simulateReadableStream } from '@mastra/core/test-utils/llm-mock';
import type { GatewayLanguageModel, MastraModelGatewayInterface, ProviderConfig } from '@mastra/core/llm';

export const MOCK_GATEWAY_ID = 'mock';
export const MOCK_MODEL_ID = `${MOCK_GATEWAY_ID}/scripted`;

const DIRECTIVE = /\[mock:([a-z-]+)\]/u;

interface PromptPart {
    type: string;
    text?: string;
    toolCallId?: string;
    mediaType?: string;
    toolName?: string;
}

interface PromptMessage {
    role: 'system' | 'user' | 'assistant' | 'tool';
    content: string | PromptPart[];
}

interface Scenario {
    /** Tool the scenario calls first; a scenario without one answers straight away. */
    tool?: string;
    args?: Record<string, unknown> | ((userText: string) => Record<string, unknown>);
    /** `context` is the text of the whole conversation as the model receives it, for scenarios that report on it. */
    reply: (output: unknown, context: string, userText: string) => string;
    /** Pause between the parts of the reply. The `slow` scenario streams for a while, so that a test finds the agent busy. */
    chunkDelayInMs?: number;
    /** Hold the first response chunk so lifecycle checks can observe a running turn before it finishes. */
    initialDelayInMs?: number;
    /** Bounded repeated tool calls for stagnation-guard integration fixtures. */
    repeatSteps?: number;
    /** Text streamed before the tool call in the same model step. */
    textBeforeTool?: string;
}

/** Reports, for each double-quoted phrase in the user's message, whether the conversation given to the model contains it. */
function contextReport(context: string, userText: string): string {
    const phrases = [...userText.matchAll(/"([^"\n]+)"/gu)].map((match) => match[1]);
    const lines = phrases.map((phrase) => `- "${phrase}": ${context.includes(phrase) ? 'present' : 'absent'}`);

    return `The conversation context I received contains:\n\n${lines.join('\n') || '- nothing to look for: quote the phrases to check'}`;
}

/** The text inside a tool result, whichever of the language-model and UI result shapes it uses. */
function plainText(value: unknown): string | undefined {
    if (typeof value === 'string') {
        return value;
    }

    if (!value || typeof value !== 'object') {
        return undefined;
    }

    const { content, text, value: inner } = value as { content?: unknown; text?: unknown; value?: unknown };

    if (Array.isArray(content)) {
        const parts = content.map(plainText);

        return parts.every((part) => part !== undefined) ? parts.filter(Boolean).join('\n') : undefined;
    }

    if (content !== undefined) {
        return plainText(content);
    }

    if (text !== undefined) {
        return plainText(text);
    }

    if (inner !== undefined) {
        return plainText(inner);
    }

    return undefined;
}

function asText(output: unknown): string {
    if (typeof output === 'string') {
        return output;
    }

    // Tool results arrive either as a language-model tool result (`value`) or as a UI tool result (`content`).
    return plainText(output) ?? JSON.stringify(output, null, 2);
}

/**
 * What a Code Mode program returned, on one line: that it ran and what it returned and logged, or with what error
 * it failed.
 */
function codeResult(output: unknown): string {
    let read = output;

    if (typeof read === 'string') {
        try {
            read = JSON.parse(read);
        } catch {
            // Not JSON: it is shown as it is.
        }
    }

    const run = typeof read === 'object' && read !== null ? (read as { value?: unknown }).value : read;

    if (typeof run !== 'object' || run === null) {
        return asText(output).trim();
    }

    const { success, result, logs, error } = run as {
        success?: boolean;
        result?: unknown;
        logs?: string[];
        error?: { name?: string; message?: string };
    };

    if (success) {
        const resultText = JSON.stringify(result);
        const logged = logs?.length ? `; it logged: ${logs.join(' | ')}` : '';

        return `ran, and returned ${resultText}${logged}`;
    }

    return `failed with ${error?.name}: ${error?.message}`;
}

function memoryResult(output: unknown): string {
    const text = asText(output);

    try {
        const result = JSON.parse(text) as { type?: string; value?: unknown };

        return result.type === 'json' ? JSON.stringify(result.value) : text;
    } catch {
        return text;
    }
}

function promptText(prompt: PromptMessage[]): string {
    return prompt
        .map((message) =>
            typeof message.content === 'string'
                ? message.content
                : message.content.map((part) => part.text ?? '').join(''),
        )
        .join('\n');
}

function toolResultText(prompt: PromptMessage[], toolCallId: string): string {
    for (let index = prompt.length - 1; index >= 0; index -= 1) {
        const message = prompt[index];

        if (message.role !== 'tool' || !Array.isArray(message.content)) {
            continue;
        }

        for (const part of message.content) {
            if (part.type === 'tool-result' && part.toolCallId === toolCallId) {
                return asText((part as { output?: unknown }).output);
            }
        }
    }

    return '';
}

/** The tools of the request being answered, for the `tools` scenario. */
let offeredTools: string[] = [];

const MOCK_QUESTION = {
    tool: 'ask_user',
    args: {
        question: 'Which accent should the mock theme use?',
        options: [
            { label: 'Cyan', description: 'The default cybercore accent', recommended: true },
            { label: 'Magenta', description: 'The danger accent' },
        ],
    },
    reply: (output) => `You chose **${asText(output).trim()}**. Noted.`,
} satisfies Scenario;

/** Use a fixed fixture file in Docker scratch, or the local workspace for the offline delegation regression. */
function scratchFixturePath(text: string, name: string): string {
    const root = text.includes('/htp-scratch') ? '/htp-scratch' : '.';

    return `${root}/${name}`;
}

const SCENARIOS: Record<string, Scenario> = {
    'image-input': { reply: (output) => `Received image: ${String(output)}` },
    files: {
        tool: 'find_files',
        args: { path: '.', maxDepth: 1 },
        reply: (output) =>
            `I listed the workspace root with \`find_files\`:\n\n${asText(output).trim()}\n\n**Tip:** ask me to open any of these files.`,
    },
    write: {
        tool: 'write_file',
        args: { path: 'mock-note.md', content: '# Mock note\n\nWritten by the scripted mock model.\n' },
        reply: () => 'Created `mock-note.md` with a short note. It shows up under **Changes**.',
    },
    'external-read': {
        tool: 'read_external_file',
        args: (text) => ({ path: text.replace(DIRECTIVE, '').trim() }),
        reply: asText,
    },
    'external-write': {
        tool: 'write_external_file',
        args: (text) => ({
            path: text
                .replace(/^Mergery assignment:\n\n/u, '')
                .replace(DIRECTIVE, '')
                .trim(),
            content: 'external-file fixture',
        }),
        reply: asText,
    },
    'external-edit': {
        tool: 'edit_external_file',
        args: (text) => ({
            path: text.replace(DIRECTIVE, '').trim(),
            old_string: 'external-file fixture',
            new_string: 'edited external-file fixture',
        }),
        reply: asText,
    },
    command: {
        tool: 'execute_command',
        args: { command: 'echo "hello from the agent shell"' },
        reply: (output) => `The shell replied:\n\n\`\`\`bash\n${asText(output).trim()}\n\`\`\``,
    },
    'background-exit': {
        tool: 'execute_command',
        args: { command: 'node -e "process.exit(7)"', background: true },
        reply: asText,
    },
    ask: MOCK_QUESTION,
    'ask-text': {
        ...MOCK_QUESTION,
        args: { question: 'Which accent should the mock theme use?' },
    },
    'ask-multi': {
        ...MOCK_QUESTION,
        args: { ...MOCK_QUESTION.args, selectionMode: 'multi_select' },
    },
    'ask-slow': {
        ...MOCK_QUESTION,
        chunkDelayInMs: 150,
        reply: (output) => `${MOCK_QUESTION.reply(output)}\n\n${'Checking the selected accent.\n'.repeat(50)}`,
    },
    plan: {
        tool: 'write_plan',
        args: {
            path: 'mock-plan.md',
            content:
                '# Mock plan\n\n## Overview\nA plan written by the scripted mock model.\n\n## Steps\n1. Do nothing.\n',
        },
        reply: (output) => `The plan review answered: ${asText(output).trim()}`,
    },
    'repeat-read': {
        tool: 'view',
        args: { path: 'src/feature/feature.ts' },
        repeatSteps: 8,
        reply: () => 'Repeated fixture reads completed.',
    },
    error: {
        tool: 'file_info',
        args: { path: 'this-file-does-not-exist.txt' },
        reply: () => 'The tool call failed, as requested.',
    },
    prompt: {
        reply: (_output, context, userText) => contextReport(context, userText),
    },
    'prompt-count': {
        reply: (_output, context, userText) =>
            [...userText.matchAll(/"([^"\n]+)"/gu)]
                .map(([, phrase]) => `"${phrase}": ${context.split(phrase).length - 1}`)
                .join('\n'),
    },
    'memory-save': {
        tool: 'update_memory',
        args: { key: 'review-style', value: 'Amber orchard' },
        reply: memoryResult,
    },
    'memory-read': {
        tool: 'read_memory',
        reply: memoryResult,
    },
    'memory-forget': {
        tool: 'update_memory',
        args: { key: 'review-style', value: null },
        reply: memoryResult,
    },
    'markdown-link': {
        reply: () => '**Added** [README.md:35](README.md:35).\n\n[Jump to line 60](README.md#L60).',
    },
    'markdown-review': {
        reply: () =>
            '**Approved** [PR #42](https://github.com/example/project/pull/42#pullrequestreview-100) and added `[Status] Has Feedback`.\n\nLeft a [comment](https://github.com/example/project/pull/42#discussion_r200) about `--app=`.',
    },
    // For checking what a mode is given: names the tools of the request, one per line.
    tools: {
        reply: () => offeredTools.join('\n'),
    },
    handoff: {
        tool: 'request_agent_handoff',
        args: {
            message: 'How should we continue?',
            handoffs: [
                { label: 'Review first', agent: 'Reviewer', prompt: 'Review the proposal.', model: 'mock/alternate' },
                { label: 'Implement', agent: 'agent', prompt: 'Implement the proposal.' },
            ],
        },
        reply: (output) => asText(output),
    },
    'handoff-invalid': {
        tool: 'request_agent_handoff',
        args: {
            handoffs: [
                { label: 'Implement', agent: 'agent', prompt: 'Implement the proposal.' },
                { label: 'Missing', agent: 'Unknown agent', prompt: 'Continue.' },
            ],
        },
        reply: (output) => asText(output),
    },
    // A call that fails for the tool: the file lies outside the workspace, which the filesystem refuses.
    crash: {
        tool: 'view',
        args: { path: '../outside-the-workspace.txt' },
        reply: () => 'The tool call failed, as requested.',
    },
    mcp: {
        tool: 'localServer_hello',
        args: { name: 'harness' },
        reply: (output) => `The workspace MCP server answered: ${asText(output).trim()}`,
    },
    'mcp-user': {
        tool: 'userServer_hello',
        args: { name: 'harness' },
        reply: (output) => `The user's MCP server answered: ${asText(output).trim()}`,
    },
    inspect: {
        tool: 'view',
        args: { path: 'src/feature/feature.ts' },
        reply: (_output, context, userText) => contextReport(context, userText),
    },
    // An agent with hooks of its own, started as a subagent: they have to run in it all the same.
    'subagent-hooked': {
        tool: 'subagent',
        args: { agentType: 'agent:hooked', task: '[mock:files]' },
        reply: (output) => `The hooked answered: ${asText(output).trim()}`,
    },
    // For a subagent: reads a file, then repeats the task it was given, which shows what reached it.
    delegate: {
        tool: 'view',
        args: { path: 'src/feature/feature.ts' },
        reply: (_output, _context, userText) => `Task received: ${userText}`,
    },
    subagent: {
        tool: 'subagent',
        args: { agentType: 'agent:reviewer', task: '[mock:delegate] Review the change.' },
        reply: (output) => `The subagent answered: ${asText(output).trim()}`,
    },
    'subagent-one-step': {
        tool: 'subagent',
        args: { agentType: 'agent:reviewer', task: '[mock:delegate] Review the change.', maxSteps: 1 },
        reply: asText,
    },
    'subagent-partial-review': {
        tool: 'subagent',
        args: { agentType: 'agent:reviewer', task: '[mock:partial-review]', maxSteps: 1 },
        reply: asText,
    },
    'partial-review': {
        tool: 'view',
        args: { path: 'src/feature/feature.ts' },
        textBeforeTool: 'I found a missing validation check.',
        reply: () => 'The review finished.',
    },
    'subagent-nested-one-step': {
        tool: 'subagent',
        args: { agentType: 'agent:delegator', task: '[mock:subagent-one-step]' },
        reply: asText,
    },
    'subagent-long-review': {
        tool: 'subagent',
        args: { agentType: 'agent:reviewer', task: '[mock:long-review]' },
        reply: asText,
    },
    'long-review': {
        tool: 'view',
        args: { path: 'src/feature/feature.ts' },
        repeatSteps: 41,
        reply: () => 'The long review finished.',
    },
    'builtin-explore': {
        tool: 'subagent',
        args: { agentType: 'explore', task: '[mock:tools]' },
        reply: (output) => `Explorer returned:\n${asText(output).trim()}`,
    },
    'builtin-explore-fork': {
        tool: 'subagent',
        args: { agentType: 'explore', task: '[mock:tools]', forked: true },
        reply: (output) => `Explorer returned:\n${asText(output).trim()}`,
    },
    'generic-tools': {
        tool: 'subagent',
        args: { agentType: 'generic', task: '[mock:tools]', forked: true },
        reply: asText,
    },
    'fork-question-guidance': {
        tool: 'subagent',
        args: {
            agentType: 'agent:trace-fixture',
            task: '[mock:prompt] "Use `ask_user` for questions that need a reply"',
            forked: true,
        },
        reply: asText,
    },
    'generic-command': {
        tool: 'subagent',
        args: { agentType: 'generic', task: '[mock:command]' },
        reply: asText,
    },
    'generic-scratch-io': {
        tool: 'subagent',
        args: (text) => ({
            agentType: 'generic',
            task: text.replace('[mock:generic-scratch-io]', '[mock:scratch-io]'),
        }),
        reply: asText,
    },
    'scratch-io': {
        tool: 'view',
        args: (text) => ({ path: scratchFixturePath(text, 'notes.txt') }),
        reply: asText,
    },
    'generic-skill': {
        tool: 'subagent',
        args: (text) => ({ agentType: 'generic', task: text.replace('[mock:generic-skill]', '[mock:load-skill]') }),
        reply: asText,
    },
    'load-skill': {
        tool: 'skill',
        args: (text) => ({ name: /\[mock:load-skill\] ([\w-]+)/u.exec(text)?.[1] }),
        reply: asText,
    },
    'generic-parallel': {
        tool: 'subagent',
        args: { agentType: 'generic', task: '[mock:write]' },
        reply: asText,
    },
    'unsupported-effort': {
        tool: 'subagent',
        args: { agentType: 'explore', task: '[mock:tools]', reasoningEffort: 'high' },
        reply: asText,
    },
    // Starts the delegator, which may start the reviewer; the delegator's own model answers with the tools it has.
    nesting: {
        tool: 'subagent',
        args: { agentType: 'agent:delegator', task: '[mock:tools]' },
        reply: (output) => `The delegator answered:\n${asText(output).trim()}`,
    },
    // The same for the reviewer, which does not name the agent tool, and for the agent that has no tool at all.
    'reviewer-tools': {
        tool: 'subagent',
        args: { agentType: 'agent:reviewer', task: '[mock:tools]' },
        reply: (output) => `The reviewer answered:\n${asText(output).trim()}`,
    },
    bare: {
        tool: 'subagent',
        args: { agentType: 'agent:bare', task: '[mock:tools]' },
        reply: (output) => `The bare answered:\n${asText(output).trim()}`,
    },
    'picky-tools': {
        tool: 'subagent',
        args: { agentType: 'agent:picky', task: '[mock:tools]' },
        reply: (output) => `The picky answered:\n${asText(output).trim()}`,
    },
    // The delegator starts the reviewer, which reads a file and repeats the task it was given.
    nested: {
        tool: 'subagent',
        args: { agentType: 'agent:reviewer', task: '[mock:delegate] Review the change.' },
        reply: (output) => `The reviewer answered: ${asText(output).trim()}`,
    },
    // The delegator starts the explorer, which is not on its list.
    'nested-explorer': {
        tool: 'subagent',
        args: { agentType: 'agent:explorer', task: '[mock:prompt] say hi' },
        reply: (output) => `The explorer answered: ${asText(output).trim()}`,
    },
    'nesting-explorer': {
        tool: 'subagent',
        args: { agentType: 'agent:delegator', task: '[mock:nested-explorer]' },
        reply: (output) => `The delegator answered: ${asText(output).trim()}`,
    },
    // A delegation that names the model the agent runs on. The reviewer's file names the alternate model, so naming
    // another is what has it run on the session's. The second one names a model no gateway serves: the scripted
    // gateway answers to any id of its own.
    'model-override': {
        tool: 'subagent',
        args: { agentType: 'agent:reviewer', task: '[mock:delegate] Review the change.', modelId: 'mock/scripted' },
        reply: (output) => `The subagent answered: ${asText(output).trim()}`,
    },
    'model-missing': {
        tool: 'subagent',
        args: {
            agentType: 'agent:reviewer',
            task: '[mock:delegate] Review the change.',
            modelId: 'nowhere/nothing',
        },
        reply: (output) => `The subagent answered: ${asText(output).trim()}`,
    },
    // The same override from inside a subagent: the delegator names the model for the reviewer it starts.
    'nesting-model': {
        tool: 'subagent',
        args: { agentType: 'agent:delegator', task: '[mock:nested-model]' },
        reply: (output) => `The delegator answered: ${asText(output).trim()}`,
    },
    'nested-model': {
        tool: 'subagent',
        args: { agentType: 'agent:reviewer', task: '[mock:delegate] Review the change.', modelId: 'mock/scripted' },
        reply: (output) => `The reviewer answered: ${asText(output).trim()}`,
    },
    // Starts the delegator, which starts the reviewer in turn: two subagent layers below the main agent.
    'nesting-run': {
        tool: 'subagent',
        args: { agentType: 'agent:delegator', task: '[mock:nested]' },
        reply: (output) => `The delegator answered: ${asText(output).trim()}`,
    },
    'subagent-explorer': {
        tool: 'subagent',
        args: { agentType: 'agent:explorer', task: '[mock:prompt] say hi' },
        reply: (output) => `The explorer answered: ${asText(output).trim()}`,
    },
    // Two agents that may start each other. `chain-start` enters the ring; each of the other two scenarios is the
    // task one of them is started with, and starts the other with the other one. Every answer repeats what it was
    // answered inside a `layer:` line, so the number of subagent layers that ran can be read off the main answer.
    'chain-start': {
        tool: 'subagent',
        args: { agentType: 'agent:chain-a', task: '[mock:chain-a]' },
        reply: (output) => `The a answered: ${asText(output).trim()}`,
    },
    'chain-a': {
        tool: 'subagent',
        args: { agentType: 'agent:chain-b', task: '[mock:chain-b]' },
        reply: (output) => `layer: ${asText(output).trim()}`,
    },
    'chain-b': {
        tool: 'subagent',
        args: { agentType: 'agent:chain-a', task: '[mock:chain-a]' },
        reply: (output) => `layer: ${asText(output).trim()}`,
    },
    // Code Mode: one program that calls two reading tools. The others try what a program cannot: reach the host, and
    // call a tool it was not given.
    code: {
        tool: 'execute_typescript',
        args: {
            code: "const listing = await external_find_files({ path: 'src' });\nconst first = await external_view({ path: 'src/feature/feature.ts' });\nconsole.log('two calls made');\nreturn { listing, first };",
        },
        reply: (output) => `The program answered: ${codeResult(output)}`,
    },
    'code-pages': {
        tool: 'execute_typescript',
        args: { code: "return 'A'.repeat(12000) + 'END_OF_FIXTURE';" },
        reply: (output) => asText(output),
    },
    'code-view': {
        tool: 'execute_typescript',
        args: {
            code: "const first = await external_view({ path: 'src/feature/feature.ts' });\nreturn { first };",
        },
        reply: (output) => `The program answered: ${codeResult(output)}`,
    },
    'code-escape': {
        tool: 'execute_typescript',
        args: {
            code: "const fs = require('fs');\nreturn fs.readdirSync('.');",
        },
        reply: (output) => `The program answered: ${codeResult(output)}`,
    },
    'code-unknown': {
        tool: 'execute_typescript',
        args: {
            code: "return await external_write_file({ path: 'x.txt', content: 'x' });",
        },
        reply: (output) => `The program answered: ${codeResult(output)}`,
    },
    // A program that stays within the search tools, for an agent allowed only those and Code Mode.
    'code-search': {
        tool: 'execute_typescript',
        args: {
            code: "const listing = await external_find_files({ path: 'src' });\nconst hits = await external_search_content({ pattern: 'feature', path: 'src' });\nreturn { listing, hits };",
        },
        reply: (output) => `The program answered: ${codeResult(output)}`,
    },
    // A program for any workspace, as the desktop test runs in the repository itself: one listing, and a sum.
    'code-any': {
        tool: 'execute_typescript',
        args: {
            code: "const listing = await external_find_files({ path: '.', maxDepth: 1 });\nreturn { listing, sum: [40, 2].reduce((total, number) => total + number, 0) };",
        },
        reply: (output) => `The program answered: ${codeResult(output)}`,
    },
    // A call with arguments the tool's schema refuses.
    'code-invalid': {
        tool: 'execute_typescript',
        args: {
            code: 'return await external_view({ path: 42 });',
        },
        reply: (output) => `The program answered: ${codeResult(output)}`,
    },
    // The seeker agent as a subagent, given a program within its tools and one outside them.
    'seeker-code': {
        tool: 'subagent',
        args: { agentType: 'agent:seeker', task: '[mock:code-search]' },
        reply: (output) => `The seeker answered: ${asText(output).trim()}`,
    },
    'seeker-code-view': {
        tool: 'subagent',
        args: { agentType: 'agent:seeker', task: '[mock:code-view]' },
        reply: (output) => `The seeker answered: ${asText(output).trim()}`,
    },
    'seeker-code-pages': {
        tool: 'subagent',
        args: { agentType: 'agent:seeker', task: '[mock:code-pages]' },
        reply: (output) => `The seeker answered: ${asText(output).trim()}`,
    },
    'parallel-tool-feedback': {
        tool: 'subagent',
        args: { agentType: 'generic', task: '[mock:slow-delegated-reply]' },
        reply: (output) => `The delegated reply was: ${asText(output)}`,
    },
    'slow-delegated-reply': {
        initialDelayInMs: 2000,
        reply: () => 'Delegated reply complete.',
    },
    'forked-tool-feedback': {
        tool: 'subagent',
        args: { agentType: 'agent:reviewer', task: '[mock:files]', forked: true },
        reply: asText,
    },
    slow: {
        chunkDelayInMs: 150,
        initialDelayInMs: 5_000,
        reply: () =>
            `${Array.from(
                { length: 60 },
                (_, line) => `Still working, line ${String(line + 1).padStart(2, '0')} of 60.\n`,
            ).join('')}Done working slowly.`,
    },
};

/** Whether a user message is one of Mastra's injected reminders rather than something the user wrote. */
function isReminder(message: PromptMessage): boolean {
    const text =
        typeof message.content === 'string'
            ? message.content
            : message.content.map((part) => part.text ?? '').join('\n');

    return text.trimStart().startsWith('<system-reminder');
}

function userText(message: PromptMessage): string {
    return typeof message.content === 'string'
        ? message.content
        : message.content.map((part) => part.text ?? '').join('\n');
}

/** The latest message the user wrote, skipping the reminders injected since then. */
function lastUserText(prompt: PromptMessage[]): string {
    for (let index = prompt.length - 1; index >= 0; index -= 1) {
        const message = prompt[index];

        if (message.role === 'user' && !isReminder(message)) {
            return userText(message);
        }
    }

    return '';
}

/** Number of tool calls the model already made in the current turn, which reminders do not end. */
function stepsSoFar(prompt: PromptMessage[]): number {
    let steps = 0;

    for (let index = prompt.length - 1; index >= 0; index -= 1) {
        const message = prompt[index];

        if (message.role === 'user' && !isReminder(message)) {
            break;
        }

        if (message.role === 'assistant' && Array.isArray(message.content)) {
            steps += message.content.filter((part) => part.type === 'tool-call').length;
        }
    }

    return steps;
}

function finishChunk(reason: string, totalTokens: number): Record<string, unknown> {
    return {
        type: 'finish',
        finishReason: reason,
        usage: { inputTokens: 14, outputTokens: 22, totalTokens, reasoningTokens: 0, cachedInputTokens: 0 },
    };
}

function textParts(id: string, text: string): Record<string, unknown>[] {
    const chunks: string[] = [];

    for (let offset = 0; offset < text.length; offset += 24) {
        chunks.push(text.slice(offset, offset + 24));
    }

    return [
        { type: 'text-start', id },
        ...chunks.map((delta) => ({ type: 'text-delta', id, delta })),
        { type: 'text-end', id },
    ];
}

function toolCallParts(callId: string, toolName: string, args: Record<string, unknown>): Record<string, unknown>[] {
    const json = JSON.stringify(args);

    return [
        { type: 'tool-input-start', id: callId, toolName },
        { type: 'tool-input-delta', id: callId, delta: json },
        { type: 'tool-input-end', id: callId },
        { type: 'tool-call', toolCallId: callId, toolName, input: json },
    ];
}

/**
 * Deterministic model for tests and demos, enabled with `HTP_MOCK_MODEL=1`. It reads a `[mock:<scenario>]` directive
 * from the user's message, makes the scenario's tool call, and then answers with text that uses the tool result.
 * The `prompt` and `inspect` scenarios report which quoted phrases from the message appear in what the model is given.
 */
export class ScriptedMockGateway implements MastraModelGatewayInterface {
    public readonly id = MOCK_GATEWAY_ID;
    public readonly name = 'Scripted mock';
    readonly #models: Record<string, GatewayLanguageModel>;

    public constructor() {
        const stream = async (options: {
            prompt: PromptMessage[];
            abortSignal?: AbortSignal;
            /** The tools the model may call, as the request names them. */
            tools?: { name?: string }[];
        }): Promise<{ stream: ReadableStream }> => {
            const prompt = options.prompt;
            offeredTools = (options.tools ?? [])
                .map((tool) => tool.name)
                .filter((name): name is string => typeof name === 'string')
                .sort((a, b) => Number(a > b) - Number(a < b));
            const steps = stepsSoFar(prompt);
            const userText = lastUserText(prompt);
            const judge = promptText(prompt.filter((message) => message.role === 'system')).includes(
                'You are the goal judge.',
            );

            if (judge || promptText(prompt).includes('[Goal attempt ')) {
                const waiting = userText.includes('[mock:goal-wait]');
                const pending =
                    userText.includes('[mock:goal-continue]') && !userText.includes('Goal fixture completed.');
                let decision = 'done';

                if (waiting) {
                    decision = 'waiting';
                } else if (pending) {
                    decision = 'continue';
                }

                const answer = judge
                    ? JSON.stringify({
                          decision,
                          reason: 'Fixture result.',
                      })
                    : 'Goal fixture completed.';

                return {
                    stream: simulateReadableStream({
                        chunks: [
                            { type: 'stream-start', warnings: [] },
                            ...textParts('goal-result', answer),
                            finishChunk('stop', 24),
                        ] as never,
                    }),
                };
            }

            const scenarioName = DIRECTIVE.exec(userText)?.[1];

            if (scenarioName === 'until-abort') {
                // Let Escape tests control when the turn ends, regardless of runner speed.
                const signal = options.abortSignal;
                signal?.throwIfAborted();
                let onAbort: () => void;

                return {
                    stream: new ReadableStream({
                        start(controller) {
                            controller.enqueue({ type: 'stream-start', warnings: [] });
                            onAbort = () => controller.error(signal?.reason);
                            signal?.addEventListener('abort', onAbort, { once: true });
                        },
                        cancel() {
                            signal?.removeEventListener('abort', onAbort);
                        },
                    }),
                };
            }

            const scenario = scenarioName ? SCENARIOS[scenarioName] : undefined;

            if (!scenario) {
                return {
                    stream: simulateReadableStream({
                        chunks: [
                            { type: 'stream-start', warnings: [] },
                            ...textParts(
                                `text-${steps}`,
                                `You said: *${userText || 'nothing'}*\n\nAdd a directive such as \`[mock:files]\`, \`[mock:write]\`, \`[mock:command]\`, \`[mock:ask]\` or \`[mock:plan]\` to see the scripted tool flows.`,
                            ),
                            {
                                type: 'finish',
                                finishReason: 'stop',
                                usage: {
                                    inputTokens: 12,
                                    outputTokens: 20,
                                    totalTokens: 32,
                                    reasoningTokens: 0,
                                    cachedInputTokens: 0,
                                },
                            },
                        ] as never,
                        chunkDelayInMs: 40,
                        initialDelayInMs: 0,
                    }),
                };
            }

            if (process.env.HTP_MOCK_DUMP === '1') {
                // For debugging: every prompt the scripted model receives, one line per message, and its tools.
                console.error(`[mock] tools: ${(options.tools ?? []).map((tool) => tool.name).join(' ')}`);

                for (const message of prompt) {
                    console.error(`[mock] ${message.role}: ${promptText([message]).replace(/\n/gu, '⏎')}`);
                }
            }

            const start: Record<string, unknown> = { type: 'stream-start', warnings: [] };
            const answer = (output: unknown): Record<string, unknown>[] => [
                start,
                // What the user wrote is left out, or a phrase the user asks about would always be found.
                ...textParts(
                    `text-${steps}`,
                    scenario.reply(
                        output,
                        promptText(prompt.filter((message) => message.role !== 'user' || isReminder(message))),
                        userText,
                    ),
                ),
                finishChunk('stop', 36),
            ];
            let chunks: Record<string, unknown>[];

            if (!scenario.tool) {
                const lastUser = prompt.findLast((message) => message.role === 'user');
                const image = Array.isArray(lastUser?.content)
                    ? lastUser.content.find((part) => part.type === 'image' || part.type === 'file')
                    : undefined;

                chunks = answer(scenarioName === 'image-input' ? image?.mediaType : undefined);
            } else if (scenarioName === 'code-pages' && steps === 1) {
                const preview = toolResultText(prompt, 'call-code-pages');
                const id = /Read resultId ([a-f0-9-]+) with offset 0/u.exec(preview)?.[1];
                chunks = id
                    ? [
                          start,
                          ...toolCallParts('call-page', 'execute_typescript', { resultId: id, offset: 11000 }),
                          finishChunk('tool-calls', 24),
                      ]
                    : answer('Missing result ID in model preview.');
            } else if (scenarioName === 'code-pages' && steps > 1) {
                chunks = answer(toolResultText(prompt, 'call-page'));
            } else if (scenarioName === 'scratch-io' && steps === 1) {
                // Only create the output if the actual delegated native view
                // reached the parent's unique marker, not another sandbox.
                const observed = toolResultText(prompt, 'call-scratch-io');
                chunks = observed.includes('separate container marker')
                    ? [
                          start,
                          ...toolCallParts('call-scratch-write', 'write_file', {
                              path: scratchFixturePath(userText, 'delegated.txt'),
                              content: 'delegated scratch from separate container marker',
                          }),
                          finishChunk('tool-calls', 24),
                      ]
                    : answer('The parent scratch marker was not found.');
            } else if (scenarioName === 'scratch-io' && steps > 1) {
                chunks = answer(toolResultText(prompt, 'call-scratch-write'));
            } else if (steps === 0 || steps < (scenario.repeatSteps ?? 0)) {
                chunks = [
                    start,
                    { type: 'reasoning-start', id: 'reasoning-0' },
                    {
                        type: 'reasoning-delta',
                        id: 'reasoning-0',
                        delta: `The user wants the "${scenarioName}" scenario, so I should call ${scenario.tool} first.`,
                    },
                    { type: 'reasoning-end', id: 'reasoning-0' },
                    ...(scenarioName === 'builtin-explore-fork'
                        ? [
                              { type: 'reasoning-start', id: 'reasoning-without-summary' },
                              { type: 'reasoning-end', id: 'reasoning-without-summary' },
                          ]
                        : []),
                    ...(scenario.textBeforeTool ? textParts(`text-${steps}`, scenario.textBeforeTool) : []),
                    ...toolCallParts(
                        scenario.repeatSteps ? `call-${scenarioName}-${steps}` : `call-${scenarioName}`,
                        scenario.tool,
                        typeof scenario.args === 'function' ? scenario.args(userText) : (scenario.args ?? {}),
                    ),
                    ...(scenarioName === 'generic-parallel'
                        ? toolCallParts('call-parallel-second', 'subagent', {
                              agentType: 'generic',
                              task: '[mock:files]',
                          })
                        : []),
                    ...(scenarioName === 'parallel-tool-feedback'
                        ? toolCallParts('call-fast-tool', 'find_files', { path: '.', maxDepth: 1 })
                        : []),
                    {
                        type: 'finish',
                        finishReason: 'tool-calls',
                        usage: {
                            inputTokens: 12,
                            outputTokens: 18,
                            totalTokens: 30,
                            reasoningTokens: 10,
                            cachedInputTokens: 0,
                        },
                    },
                ];
            } else if (scenarioName === 'plan' && steps === 1) {
                // The plan is submitted at the path the plan writer reported, which differs between workspaces and quick chats.
                const written = JSON.parse(toolResultText(prompt, 'call-plan')) as {
                    path?: string;
                    value?: { path?: string };
                };
                const path = written.path ?? written.value?.path ?? 'mock-plan.md';
                chunks = [
                    start,
                    ...toolCallParts('call-submit', 'submit_plan', { path }),
                    {
                        type: 'finish',
                        finishReason: 'tool-calls',
                        usage: {
                            inputTokens: 12,
                            outputTokens: 8,
                            totalTokens: 20,
                            reasoningTokens: 0,
                            cachedInputTokens: 0,
                        },
                    },
                ];
            } else if (!(options.tools ?? []).some((tool) => tool.name === scenario.tool)) {
                // Withheld from this request, as the agent tool is at the nesting limit.
                chunks = answer(`The ${scenario.tool} tool is not offered to me.`);
            } else {
                chunks = answer(
                    toolResultText(prompt, scenarioName === 'plan' ? 'call-submit' : `call-${scenarioName}`),
                );
            }

            return {
                stream: simulateReadableStream({
                    chunks: chunks as never,
                    chunkDelayInMs: scenario.chunkDelayInMs ?? 40,
                    initialDelayInMs: scenario.initialDelayInMs ?? 0,
                }),
            };
        };

        this.#models = Object.fromEntries(
            ['scripted', 'alternate'].map((modelId) => [
                modelId,
                new MastraLanguageModelV2Mock({
                    provider: MOCK_GATEWAY_ID,
                    modelId,
                    doStream: stream,
                    doGenerate: async ({ prompt }) => {
                        const system = promptText(prompt.filter((message) => message.role === 'system'));

                        if (!system.includes('you will generate a short title based on a conversation transcript')) {
                            throw new Error('The mock only supports non-streaming title generation.');
                        }

                        return {
                            content: promptText(prompt).includes('[fixture:title]')
                                ? [{ type: 'text', text: `Title generated by ${modelId}` }]
                                : [],
                            finishReason: 'stop',
                            usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
                            warnings: [],
                        };
                    },
                }),
            ]),
        );
    }

    public handlesModel(modelId: string): boolean {
        return modelId.startsWith(`${this.id}/`);
    }

    public async fetchProviders(): Promise<Record<string, ProviderConfig>> {
        return {
            [MOCK_GATEWAY_ID]: {
                name: 'Scripted mock',
                // Two ids backed by the same script, so tests can tell apart models chosen by name.
                models: ['scripted', 'alternate'],
                apiKeyEnvVar: 'MOCK_API_KEY',
                apiKeyHeader: 'Authorization',
                gateway: this.id,
            },
        };
    }

    public buildUrl(): string {
        return 'http://127.0.0.1/mock';
    }

    public async getApiKey(): Promise<string> {
        return 'mock';
    }

    public async resolveAuth(): Promise<{ apiKey: string; source: 'gateway' }> {
        return { apiKey: 'mock', source: 'gateway' };
    }

    public async resolveLanguageModel({
        modelId = 'scripted',
    }: { modelId?: string } = {}): Promise<GatewayLanguageModel> {
        return this.#models[modelId.split('/').at(-1) ?? ''] ?? this.#models.scripted;
    }

    public serializeForSpan(): { id: string; name: string } {
        return { id: this.id, name: this.name };
    }
}
