import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout } from 'node:timers/promises';
import { TelegramAdapter, type TelegramAdapterConfig } from '@chat-adapter/telegram';
import type { Logger } from './log.js';

const MAX_ATTEMPTS = 4;
const BUDGET_MS = 30_000;
const REQUEST_TIMEOUT_MS = 5_000;

export class TelegramDeliveryError extends Error {
    constructor(readonly classification: string) {
        super(`Telegram delivery failed: ${classification}`);
        this.name = 'TelegramDeliveryError';
    }
}

/** Retry only explicit rejections: an interrupted send may already have arrived. */
export class DeliveryTelegramAdapter extends TelegramAdapter {
    readonly #signals = new AsyncLocalStorage<AbortSignal>();
    readonly #rejections = new WeakMap<object, { retryAfter?: number }>();

    constructor(
        config: TelegramAdapterConfig,
        private readonly lifetime: AbortSignal,
        private readonly log: Logger,
    ) {
        super(config);
    }

    withSignal<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
        return this.#signals.run(signal, operation);
    }

    protected override throwTelegramApiError(
        method: string,
        status: number,
        data: { ok: boolean; error_code?: number; parameters?: { retry_after?: number } },
    ): never {
        try {
            return super.throwTelegramApiError(method, status, data);
        } catch (error) {
            const code = data.error_code ?? status;
            if (error instanceof Error && (code === 429 || code >= 500)) {
                this.#rejections.set(error, { retryAfter: data.parameters?.retry_after });
            }
            throw error;
        }
    }

    protected override async telegramFetch<T>(
        method: string,
        payload?: Record<string, unknown> | FormData,
        request?: { signal?: AbortSignal; timeoutMs?: number },
    ): Promise<T> {
        if (method !== 'sendMessage' && method !== 'setMessageReaction') {
            return super.telegramFetch<T>(method, payload, request);
        }
        const signals = [this.lifetime];
        const local = this.#signals.getStore();
        if (local) {
            signals.push(local);
        }
        if (request?.signal) {
            signals.push(request.signal);
        }
        const signal = AbortSignal.any(signals);
        const started = Date.now();
        for (let attempt = 1; ; attempt++) {
            signal.throwIfAborted();
            try {
                const result = await super.telegramFetch<T>(method, payload, {
                    signal,
                    timeoutMs: Math.min(REQUEST_TIMEOUT_MS, BUDGET_MS - (Date.now() - started)),
                });
                this.log.info('Telegram delivery completed', { method, attempt });
                return result;
            } catch (error) {
                if (signal.aborted) {
                    this.log.info('Telegram delivery cancelled', { method, attempt });
                    throw new TelegramDeliveryError('cancelled');
                }
                const rejection = error instanceof Error ? this.#rejections.get(error) : undefined;
                // Reactions replace a value and are safe to repeat after an ambiguous response.
                const ambiguous = error instanceof Error && error.name === 'NetworkError';
                const retryable = Boolean(rejection) || (ambiguous && method === 'setMessageReaction');
                const classification = rejection ? 'transient-rejection' : ambiguous ? 'ambiguous' : 'permanent';
                const backoff = 250 * 2 ** (attempt - 1) * (0.5 + Math.random() * 0.5);
                const retryAfter = rejection?.retryAfter;
                const delay = Math.max(backoff, Number.isFinite(retryAfter) ? Math.max(0, retryAfter!) * 1_000 : 0);
                const retry = retryable && attempt < MAX_ATTEMPTS && Date.now() - started + delay < BUDGET_MS;
                this.log.warn('Telegram delivery attempt failed', { method, attempt, classification, retry });
                if (!retry) {
                    // Do not let the adapter's split-send rate-limit loop restart an exhausted chunk.
                    if (retryable || ambiguous) {
                        throw new TelegramDeliveryError(retryable ? 'exhausted' : 'ambiguous');
                    }
                    throw error;
                }
                await setTimeout(delay, undefined, { signal });
            }
        }
    }
}
