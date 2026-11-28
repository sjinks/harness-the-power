import { MastraLanguageModelV2Mock, simulateReadableStream } from '@mastra/core/test-utils/llm-mock';
import type { GatewayLanguageModel, MastraModelGatewayInterface, ProviderConfig } from '@mastra/core/llm';

export const MOCK_GATEWAY_ID = 'mock';
export const MOCK_MODEL_ID = `${MOCK_GATEWAY_ID}/scripted`;

const DIRECTIVE = /\[mock:([a-z-]+)\]/;

interface PromptPart {
    type: string;
    text?: string;
    toolCallId?: string;
    toolName?: string;
}

interface PromptMessage {
    role: 'system' | 'user' | 'assistant' | 'tool';
    content: string | PromptPart[];
}

interface Scenario {
    /** Tool the scenario calls first; a scenario without one answers straight away. */
    tool?: string;
    args?: Record<string, unknown>;
    /** `context` is the text of the whole conversation as the model receives it, for scenarios that report on it. */
    reply: (output: unknown, context: string, userText: string) => string;
    /** Pause between the parts of the reply. The `slow` scenario streams for a while, so that a test finds the agent busy. */
    chunkDelayInMs?: number;
}

/** Reports, for each double-quoted phrase in the user's message, whether the conversation given to the model contains it. */
function contextReport(context: string, userText: string): string {
    const phrases = [...userText.matchAll(/"([^"\n]+)"/g)].map((match) => match[1]);
    const lines = phrases.map((phrase) => `- "${phrase}": ${context.includes(phrase) ? 'present' : 'absent'}`);
    return `The conversation context I received contains:\n\n${lines.join('\n') || '- nothing to look for: quote the phrases to check'}`;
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

function asText(output: unknown): string {
    if (typeof output === 'string') {
        return output;
    }
    // Tool results arrive either as a language-model tool result (`value`) or as a UI tool result (`content`).
    return plainText(output) ?? JSON.stringify(output, null, 2);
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
    return text !== undefined ? plainText(text) : inner !== undefined ? plainText(inner) : undefined;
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

const SCENARIOS: Record<string, Scenario> = {
    files: {
        tool: 'find_files',
        args: { path: '.', depth: 1 },
        reply: (output) =>
            `I listed the workspace root with \`find_files\`:\n\n${asText(output).trim()}\n\n**Tip:** ask me to open any of these files.`,
    },
    write: {
        tool: 'write_file',
        args: { path: 'mock-note.md', content: '# Mock note\n\nWritten by the scripted mock model.\n' },
        reply: () => 'Created `mock-note.md` with a short note. It shows up under **Changes**.',
    },
    command: {
        tool: 'execute_command',
        args: { command: 'echo "hello from the agent shell"' },
        reply: (output) => `The shell replied:\n\n\`\`\`bash\n${asText(output).trim()}\n\`\`\``,
    },
    ask: {
        tool: 'ask_user',
        args: {
            question: 'Which accent should the mock theme use?',
            options: [
                { label: 'Cyan', description: 'The default cybercore accent', recommended: true },
                { label: 'Magenta', description: 'The danger accent' },
            ],
        },
        reply: (output) => `You chose **${asText(output).trim()}**. Noted.`,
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
    error: {
        tool: 'file_info',
        args: { path: 'this-file-does-not-exist.txt' },
        reply: () => 'The tool call failed, as requested.',
    },
    prompt: {
        reply: (_output, context, userText) => contextReport(context, userText),
    },
    // For checking what a mode is given: names the tools of the request, one per line.
    tools: {
        reply: () => offeredTools.join('\n'),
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
    slow: {
        chunkDelayInMs: 150,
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
    const chunks = text.match(/.{1,24}/gs) ?? [];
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
    readonly id = MOCK_GATEWAY_ID;
    readonly name = 'Scripted mock';
    readonly #model: GatewayLanguageModel;

    constructor() {
        const stream = async (options: {
            prompt: PromptMessage[];
            /** The tools the model may call, as the request names them. */
            tools?: { name?: string }[];
        }): Promise<{ stream: ReadableStream }> => {
            const prompt = options.prompt;
            offeredTools = (options.tools ?? [])
                .map((tool) => tool.name)
                .filter((name): name is string => typeof name === 'string')
                .sort();
            const steps = stepsSoFar(prompt);
            const userText = lastUserText(prompt);
            const scenarioName = DIRECTIVE.exec(userText)?.[1];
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
                    console.error(`[mock] ${message.role}: ${promptText([message]).replace(/\n/g, '⏎')}`);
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
                chunks = answer(undefined);
            } else if (steps === 0) {
                chunks = [
                    start,
                    { type: 'reasoning-start', id: 'reasoning-0' },
                    {
                        type: 'reasoning-delta',
                        id: 'reasoning-0',
                        delta: `The user wants the "${scenarioName}" scenario, so I should call ${scenario.tool} first.`,
                    },
                    { type: 'reasoning-end', id: 'reasoning-0' },
                    ...toolCallParts(`call-${scenarioName}`, scenario.tool, scenario.args ?? {}),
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
            } else {
                chunks = answer(
                    toolResultText(prompt, scenarioName === 'plan' ? 'call-submit' : `call-${scenarioName}`),
                );
            }
            return {
                stream: simulateReadableStream({
                    chunks: chunks as never,
                    chunkDelayInMs: scenario?.chunkDelayInMs ?? 40,
                    initialDelayInMs: 0,
                }),
            };
        };
        this.#model = new MastraLanguageModelV2Mock({
            provider: MOCK_GATEWAY_ID,
            modelId: 'scripted',
            doStream: stream,
        });
    }

    handlesModel(modelId: string): boolean {
        return modelId.startsWith(`${this.id}/`);
    }

    async fetchProviders(): Promise<Record<string, ProviderConfig>> {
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

    buildUrl(): string {
        return 'http://127.0.0.1/mock';
    }

    async getApiKey(): Promise<string> {
        return 'mock';
    }

    async resolveAuth(): Promise<{ apiKey: string; source: 'gateway' }> {
        return { apiKey: 'mock', source: 'gateway' };
    }

    async resolveLanguageModel(): Promise<GatewayLanguageModel> {
        return this.#model;
    }

    serializeForSpan(): { id: string; name: string } {
        return { id: this.id, name: this.name };
    }
}
