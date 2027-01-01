import { createHash } from 'node:crypto';
import type { ProcessLLMRequestArgs, Processor } from '@mastra/core/processors';
import { TOOL } from './tools.js';

const MAX_REFERENCES = 256;

/** Fresh reads still execute. Only a later identical, currently visible body is replaced in the model prompt. */
export class ReadReuseProcessor implements Processor {
    public readonly id = 'htp-read-reuse';

    public processLLMRequest({ prompt }: ProcessLLMRequestArgs) {
        const calls = new Map<string, string>();
        const ids = new Set<string>();

        for (const message of prompt) {
            if (message.role !== 'assistant') {
                continue;
            }

            for (const part of message.content) {
                if (part.type !== 'tool-call') {
                    continue;
                }

                if (ids.has(part.toolCallId)) {
                    calls.delete(part.toolCallId);
                    continue;
                }

                ids.add(part.toolCallId);
                const path =
                    part.input && typeof part.input === 'object' && 'path' in part.input ? part.input.path : undefined;

                if (
                    part.toolName === TOOL.view &&
                    typeof path === 'string' &&
                    path.length <= 1024 &&
                    part.toolCallId.length <= 256
                ) {
                    calls.set(part.toolCallId, path);
                }
            }
        }

        const references = new Map<string, string>();
        const projected = prompt.map((message) => {
            // User turns and native user-role state/continuation messages are conservative reuse boundaries.
            if (message.role === 'user') {
                references.clear();
            }

            if (message.role !== 'tool') {
                return message;
            }

            const content = message.content.map((part) => {
                const path = calls.get(part.toolCallId);

                if (
                    part.toolName !== TOOL.view ||
                    !path ||
                    part.output.type !== 'text' ||
                    !part.output.value.split('\n').some((line) => /^\d+→/u.test(line.trimStart()))
                ) {
                    return part;
                }

                const key = createHash('sha256')
                    .update(JSON.stringify([path, part.output.value]))
                    .digest('hex');
                const previous = references.get(key);

                if (!previous) {
                    references.set(key, part.toolCallId);

                    if (references.size > MAX_REFERENCES) {
                        references.delete(references.keys().next().value!);
                    }

                    return part;
                }

                if (previous === part.toolCallId) {
                    return part;
                }

                const value = `Fresh view result for requested path ${JSON.stringify(path)} is identical to earlier tool call ${JSON.stringify(previous)} in this context. Reuse that full result.`;

                if (value.length >= part.output.value.length) {
                    return part;
                }

                return {
                    ...part,
                    output: {
                        type: 'text' as const,
                        value,
                    },
                };
            });

            return { ...message, content };
        });
        const changed = projected.some((message, index) => {
            const original = prompt[index];

            return (
                message.role === 'tool' &&
                original.role === 'tool' &&
                message.content.some((part, partIndex) => part !== original.content[partIndex])
            );
        });

        return changed ? { prompt: projected } : undefined;
    }
}
