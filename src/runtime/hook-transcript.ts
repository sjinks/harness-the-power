import { isUserMessage, resultText } from './hook-events.js';

/** A stored message, loosely typed: the transcript only reads what every message has. */
export interface TranscriptMessage {
    role?: string;
    createdAt?: Date | string | number;
    content?: { parts?: unknown; metadata?: { signal?: { type?: unknown } } };
}

/**
 * The transcript of a session for hooks that read `transcriptPath`, in the layout Claude Code keeps its transcripts
 * in: one JSON object per line, a message each. An assistant line holds the text and the tool calls of one answer;
 * a tool call that has a result is followed by a line with that result.
 */
export function transcriptLines(messages: TranscriptMessage[], common: { sessionId: string; cwd: string }): string[] {
    const lines: string[] = [];
    const shared = { sessionId: common.sessionId, cwd: common.cwd };

    for (const message of messages) {
        const createdAt = new Date(message.createdAt ?? Date.now());
        const timestamp = Number.isNaN(createdAt.getTime()) ? new Date().toISOString() : createdAt.toISOString();
        const parts = Array.isArray(message.content?.parts) ? (message.content.parts as Record<string, unknown>[]) : [];

        if (isUserMessage(message)) {
            const text = parts
                .map((part) => (part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
                .join('');

            if (text.trim().length > 0) {
                lines.push(
                    JSON.stringify({ ...shared, type: 'user', timestamp, message: { role: 'user', content: text } }),
                );
            }

            continue;
        }

        if (message.role !== 'assistant') {
            continue;
        }

        const content: Record<string, unknown>[] = [];
        const results: Record<string, unknown>[] = [];

        for (const part of parts) {
            if (part.type === 'text' && typeof part.text === 'string' && part.text.length > 0) {
                content.push({ type: 'text', text: part.text });
            }

            const invocation = part.toolInvocation;

            if (part.type !== 'tool-invocation' || typeof invocation !== 'object' || invocation === null) {
                continue;
            }

            const call = invocation as Record<string, unknown>;

            if (typeof call.toolCallId !== 'string' || typeof call.toolName !== 'string') {
                continue;
            }

            content.push({ type: 'tool_use', id: call.toolCallId, name: call.toolName, input: call.args ?? {} });

            if (call.state === 'result') {
                results.push(call);
            }
        }

        if (content.length > 0) {
            lines.push(
                JSON.stringify({ ...shared, type: 'assistant', timestamp, message: { role: 'assistant', content } }),
            );
        }

        for (const call of results) {
            lines.push(
                JSON.stringify({
                    ...shared,
                    type: 'user',
                    timestamp,
                    message: {
                        role: 'user',
                        content: [
                            {
                                type: 'tool_result',
                                tool_use_id: call.toolCallId,
                                content: resultText(call.result),
                                is_error: call.isError === true,
                            },
                        ],
                    },
                }),
            );
        }
    }

    return lines;
}
