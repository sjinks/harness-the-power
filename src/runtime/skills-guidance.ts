import type { InputProcessor } from '@mastra/core/processors';

const GUIDANCE =
    'When a skill matches the task, load it with `skill` by name. If names collide, pass the listed location as the name. Use `skill_read` to read skill files.';

export const skillsGuidance: InputProcessor = {
    id: 'htp-skills-guidance',
    processLLMRequest({ prompt }) {
        // Keep Mastra's catalog and file aliases. Replace only its guidance immediately after the catalog.
        const index = prompt.findIndex((message, index) => {
            const previous = prompt[index - 1];
            return (
                previous?.role === 'system' &&
                previous.content.startsWith('# Available Skills\n\n') &&
                message.role === 'system' &&
                message.content.startsWith(
                    'IMPORTANT: Skills are NOT tools. Do not call skill names directly as tool names.',
                )
            );
        });
        if (index < 0) {
            return undefined;
        }
        return {
            prompt: prompt.map((message, position) =>
                position === index && message.role === 'system' ? { ...message, content: GUIDANCE } : message,
            ),
        };
    },
};
