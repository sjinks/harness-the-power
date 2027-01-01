import type { MergeryRunEvent } from '../../../shared/mergery.js';
import type { Logger } from '../../../runtime/log.js';
import type { RuntimeState } from '../../runtime-process.js';
import { MergeryError, type MergeryReply } from './client.js';

/** Local runtime transport only; the pairing client owns delivery and retry policy. */
export function createMergeryReply(
    getRuntimeState: () => RuntimeState,
    log: Pick<Logger, 'warn'>,
    request: typeof fetch = fetch,
): MergeryReply {
    return async (input, signal, preferences, onEvent, conversationKey, globalInstructions, scratchKey) => {
        const state = getRuntimeState();

        if (state.type !== 'ready') {
            throw new Error('The runtime is unavailable.');
        }

        const response = await request(new URL('/htp/mergery/reply', state.url), {
            method: 'POST',
            headers: { Authorization: `Bearer ${state.token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ input, ...preferences, conversationKey, globalInstructions, scratchKey }),
            redirect: 'error',
            signal,
        });

        if (!response.ok) {
            log.warn('Mergery runtime request rejected', { status: response.status });

            if (response.status === 400) {
                throw new MergeryError('Invalid Mergery assignment settings. Check the selected agent settings.', 400);
            }

            if (response.status === 503) {
                throw new MergeryError('Configure a default model in Harness before enabling automatic replies.');
            }

            if (response.status === 424) {
                throw new MergeryError(
                    'Could not open Mergery Scratch. Check that the folder is available in app storage.',
                );
            }

            if (response.status === 422) {
                throw new MergeryError('The selected Mergery model is unavailable. Choose another model.');
            }

            throw new MergeryError('The configured model could not generate a complete Mergery reply.');
        }

        if (!response.body) {
            throw new MergeryError('Harness could not open the assignment session.');
        }

        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = '';
        let answer: string | undefined;

        try {
            for (;;) {
                const { value, done } = await reader.read();

                if (done) {
                    break;
                }

                buffer += value;
                let boundary = buffer.indexOf('\n');

                while (boundary >= 0) {
                    const event = JSON.parse(buffer.slice(0, boundary)) as MergeryRunEvent;
                    buffer = buffer.slice(boundary + 1);
                    onEvent(event);

                    if (event.type === 'done') {
                        answer = event.text;
                    }

                    if (event.type === 'error') {
                        throw new MergeryError(
                            event.message ??
                                'No reply was handed back by the Harness session. Open it to continue, or prepare a reply from its saved output.',
                        );
                    }

                    boundary = buffer.indexOf('\n');
                }
            }

            if (answer !== undefined) {
                return answer;
            }

            throw new MergeryError('The assignment session disconnected.');
        } finally {
            await reader.cancel().catch(() => undefined);
            reader.releaseLock();
        }
    };
}
