import type { AdapterPostableMessage } from 'chat';

export type TelegramReply = (message: AdapterPostableMessage) => Promise<void>;

const UPDATE_INTERVAL_MS = 120_000;

/** Orders replies to one Telegram turn and limits progress updates while the agent is active. */
export class TelegramProgress {
    #replies = Promise.resolve();
    #timer?: NodeJS.Timeout;
    #updateQueued = false;
    #activity = '';

    public constructor(private readonly post: TelegramReply) {}

    public reply(message: AdapterPostableMessage, post = this.post): void {
        // The delivery callback reports failures; keep the queue usable for later replies.
        this.#replies = this.#replies.then(() => post(message)).catch(() => undefined);
    }

    public working(activity: string): void {
        this.#activity = activity;

        if (this.#timer) {
            return;
        }

        const timer = setInterval(() => {
            if (this.#updateQueued) {
                return;
            }

            this.#updateQueued = true;
            this.#replies = this.#replies.then(async () => {
                try {
                    // Skip updates that were queued before a pause, stop, or result.
                    if (this.#timer === timer) {
                        await this.post(`Still working. ${this.#activity}`);
                    }
                } catch {
                    // Delivery failures must not block the result queued behind this update.
                } finally {
                    this.#updateQueued = false;
                }
            });
        }, UPDATE_INTERVAL_MS);

        timer.unref();
        this.#timer = timer;
    }

    public pause(): void {
        clearInterval(this.#timer);
        this.#timer = undefined;
    }
}
