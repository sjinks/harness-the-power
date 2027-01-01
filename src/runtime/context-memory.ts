import { type MastraDBMessage } from '@mastra/core/agent';
import { Memory } from '@mastra/memory';

/** The context returned by Mastra for one thread and resource. */
export type MemoryContext = Awaited<ReturnType<Memory['getContext']>>;

/** Memory with the same local token estimator used by the context-window view. */
export class ContextMemory extends Memory {
    readonly #counter = this.createMemoryTokenCounter();

    public estimate(context: MemoryContext, modelId: string | undefined) {
        return this.#counter.runWithModelContext(modelId, () => {
            const messages = context.messages;
            const messageTokens = messages.length ? this.#counter.countMessages(messages) : 0;
            const retained = context.continuationMessage ? [...messages, context.continuationMessage] : messages;

            return {
                messageTokens,
                observationTokens: context.omRecord?.observationTokenCount ?? 0,
                estimatedTokens:
                    (retained.length ? this.#counter.countMessages(retained) : 0) +
                    (context.systemMessage ? this.#counter.countString(context.systemMessage) : 0),
            };
        });
    }

    public countMessages(messages: MastraDBMessage[], modelId: string | undefined): number {
        return this.#counter.runWithModelContext(modelId, () =>
            messages.length ? this.#counter.countMessages(messages) : 0,
        );
    }
}
