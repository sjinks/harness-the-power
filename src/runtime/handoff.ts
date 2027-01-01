import { createTool } from '@mastra/core/tools';
import type { AgentControllerMode, AgentControllerRequestContext } from '@mastra/core/agent-controller';
import { z } from 'zod';
import { type HandoffOffer, REQUEST_AGENT_HANDOFF } from '../shared/handoff.js';
import type { ModelInfo } from '../shared/protocol.js';

export const INTERACTIVE_HANDOFFS = 'htpInteractiveHandoffs';

const nonempty = z.string().trim().min(1);
export const handoffOfferSchema: z.ZodType<HandoffOffer> = z.object({
    message: nonempty.optional(),
    choices: z
        .array(
            z.object({
                label: nonempty,
                agentName: nonempty,
                modeId: nonempty,
                prompt: nonempty,
                modelId: nonempty.optional(),
            }),
        )
        .min(1)
        .max(5),
});

export const handoffDecisionSchema = z.object({
    runId: nonempty,
    choice: z.number().int().min(0).max(4).nullable(),
});

export function handoffTarget(modes: readonly AgentControllerMode[], agent: string, customOnly = false) {
    const name = agent.toLowerCase();

    if (name === 'agent') {
        return modes.find(({ id }) => id === 'build');
    }

    return modes.find(
        (mode) =>
            !mode.metadata?.routingOnly &&
            (!customOnly || mode.metadata?.kind === 'custom-agent') &&
            (mode.id.toLowerCase() === name || mode.name?.toLowerCase() === name),
    );
}

type HandoffModel = Pick<ModelInfo, 'id' | 'displayName' | 'hasApiKey'>;

export function createHandoffTool(
    modes: readonly AgentControllerMode[],
    models: () => Promise<HandoffModel[]>,
    offer: (handoff: HandoffOffer, link: AgentControllerRequestContext, signal?: AbortSignal) => Promise<boolean>,
) {
    return createTool({
        id: REQUEST_AGENT_HANDOFF,
        description:
            'Offer one to five next steps after completing your work. The user can choose an agent and send the displayed follow-up prompt in this conversation. Finish your current response after calling this tool.',
        inputSchema: z.object({
            message: nonempty.optional(),
            handoffs: z
                .array(
                    z.object({
                        label: nonempty,
                        agent: nonempty.describe('Name of an available custom agent, or agent for the default Agent.'),
                        prompt: nonempty,
                        model: nonempty
                            .optional()
                            .describe('An available model ID or exact display name. Omit to keep the current model.'),
                    }),
                )
                .min(1)
                .max(5),
        }),
        execute: async ({ message, handoffs }, context) => {
            const request = context.requestContext;
            const link = request.get<'controller', AgentControllerRequestContext | undefined>('controller');

            if (!request.get(INTERACTIVE_HANDOFFS) || !link?.threadId || !link.session.modeId) {
                return { error: 'Agent handoffs require an interactive chat.' };
            }

            const available = handoffs.some(({ model }) => model)
                ? (await models()).filter(({ hasApiKey }) => hasApiKey)
                : [];
            const choices: HandoffOffer['choices'] = [];

            for (const { label, agent, prompt, model } of handoffs) {
                const target = handoffTarget(modes, agent, true);

                if (!target) {
                    return { error: `Handoff agent is unavailable: ${agent}` };
                }

                let modelId: string | undefined;

                if (model) {
                    const matches = available.filter(({ displayName }) => displayName === model);
                    modelId = available.find(({ id }) => id === model)?.id;

                    if (!modelId && matches.length === 1) {
                        modelId = matches[0].id;
                    }

                    if (!modelId) {
                        return { error: `Handoff model is unavailable or ambiguous: ${model}` };
                    }
                }

                choices.push({
                    label,
                    agentName: target.name ?? target.id,
                    modeId: target.id,
                    prompt,
                    modelId,
                });
            }

            return (await offer({ message, choices }, link, context.abortSignal ?? link.abortSignal))
                ? { offered: true }
                : { error: 'This turn already has a handoff offer or is no longer active.' };
        },
    });
}
