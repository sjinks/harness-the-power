import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout } from 'node:timers/promises';
import { TelegramAdapter, type TelegramAdapterConfig } from '@chat-adapter/telegram';
import type { TelegramDeliveryDiagnostic, TelegramDeliveryFailureReason } from '../shared/telegram.js';
import type { Logger } from './log.js';
import { unconfirmedResponseReason } from './telegram-transport-diagnostics.js';

const MAX_ATTEMPTS = 4;
const BUDGET_MS = 30_000;
const REQUEST_TIMEOUT_MS = 5_000;
const MIN_REQUEST_TIMEOUT_MS = 1_000;

export type TelegramPollingFailure = 'conflict' | 'authentication' | 'rate-limited' | 'unavailable';

function classifyPollingFailure(code: number): TelegramPollingFailure {
    if (code === 409) {
        return 'conflict';
    }

    if (code === 401 || code === 403 || code === 404) {
        return 'authentication';
    }

    return code === 429 ? 'rate-limited' : 'unavailable';
}

interface RetryRejection {
    explicit: boolean;
    diagnostic: TelegramDeliveryDiagnostic;
}

function rejectionDiagnostic(code: number, hint: unknown): TelegramDeliveryDiagnostic {
    const diagnostic: TelegramDeliveryDiagnostic = {
        reason: code === 429 ? 'rate-limited' : 'server-rejected',
    };

    if (hint === undefined) {
        return diagnostic;
    }

    if (typeof hint === 'number' && Number.isSafeInteger(hint) && hint >= 0) {
        diagnostic.retryAfterSeconds = hint;
    } else {
        // Do not shorten an unrecognized provider delay into a rapid retry.
        // Retain the rejected reply for manual use.
        diagnostic.invalidRetryAfter = true;
    }

    return diagnostic;
}

export class TelegramDeliveryError extends Error {
    public constructor(
        public readonly classification: Exclude<TelegramDeliveryFailureReason, 'permanent'> | 'cancelled',
        public readonly diagnostic?: TelegramDeliveryDiagnostic,
    ) {
        super(`Telegram delivery failed: ${classification}`);
        this.name = 'TelegramDeliveryError';
    }
}

/** Retry only explicit rejections: an interrupted send may already have arrived. */
export class DeliveryTelegramAdapter extends TelegramAdapter {
    readonly #signals = new AsyncLocalStorage<AbortSignal>();
    readonly #pollingFailures = new WeakMap<object, TelegramPollingFailure>();
    readonly #rejections = new WeakMap<object, RetryRejection>();

    public constructor(
        config: TelegramAdapterConfig,
        private readonly lifetime: AbortSignal,
        private readonly log: Logger,
        private readonly reportPollingFailure?: (failure?: TelegramPollingFailure) => void,
    ) {
        super(config);
    }

    public withSignal<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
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

            if (error instanceof Error && (method === 'getUpdates' || method === 'getMe')) {
                this.#pollingFailures.set(error, classifyPollingFailure(code));
            }

            if (error instanceof Error && (code === 429 || code >= 500)) {
                this.#rejections.set(error, {
                    explicit: typeof data.ok === 'boolean' && !data.ok,
                    diagnostic: rejectionDiagnostic(code, data.parameters?.retry_after),
                });
            }

            throw error;
        }
    }

    protected override async telegramFetch<T>(
        method: string,
        payload?: Record<string, unknown> | FormData,
        request?: { signal?: AbortSignal; timeoutMs?: number },
    ): Promise<T> {
        if (method === 'getUpdates' || method === 'getMe') {
            try {
                const result = await super.telegramFetch<T>(method, payload, request);

                // Bot identity alone does not establish that polling works.
                if (method === 'getUpdates' && !this.lifetime.aborted) {
                    this.reportPollingFailure?.();
                }

                return result;
            } catch (error) {
                // The SDK also aborts getUpdates deliberately when collecting media
                // groups. Do not misreport that, or a disconnected bot, as unhealthy.
                if (!this.lifetime.aborted && !request?.signal?.aborted) {
                    const classification = error instanceof Error ? this.#pollingFailures.get(error) : undefined;
                    this.reportPollingFailure?.(classification ?? 'unavailable');
                }

                throw error;
            }
        }

        if (method !== 'sendMessage' && method !== 'sendRichMessage' && method !== 'setMessageReaction') {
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
        const deadline = performance.now() + BUDGET_MS;
        let attempt = 0;
        let lastDiagnostic: TelegramDeliveryDiagnostic | undefined;

        try {
            for (;;) {
                signal.throwIfAborted();
                const remaining = deadline - performance.now();

                if (remaining < MIN_REQUEST_TIMEOUT_MS) {
                    this.log.warn('Telegram delivery budget exhausted', { method, attempt });

                    throw new TelegramDeliveryError('exhausted', lastDiagnostic);
                }

                attempt++;

                try {
                    const result = await super.telegramFetch<T>(method, payload, {
                        signal,
                        timeoutMs: Math.min(REQUEST_TIMEOUT_MS, remaining),
                    });

                    this.log.info('Telegram delivery completed', { method, attempt });

                    return result;
                } catch (error) {
                    signal.throwIfAborted();
                    const rejection = error instanceof Error ? this.#rejections.get(error) : undefined;
                    const explicitlyRejected = rejection?.explicit ?? false;
                    // Reactions replace a value and are safe to repeat after an ambiguous response.
                    const ambiguous = rejection
                        ? !rejection.explicit
                        : error instanceof Error && (error.name === 'NetworkError' || error.name === 'AbortError');
                    const retryable = explicitlyRejected || (ambiguous && method === 'setMessageReaction');
                    let classification = 'permanent';

                    if (explicitlyRejected) {
                        classification = 'transient-rejection';
                    } else if (ambiguous) {
                        classification = 'ambiguous';
                    }

                    let diagnostic: TelegramDeliveryDiagnostic | undefined;

                    if (explicitlyRejected) {
                        diagnostic = rejection?.diagnostic;
                    } else if (ambiguous) {
                        diagnostic = { ...rejection?.diagnostic, reason: unconfirmedResponseReason(error) };
                    }

                    lastDiagnostic = diagnostic;
                    const backoff = 250 * 2 ** (attempt - 1) * (0.5 + Math.random() * 0.5);
                    const retryAfter = rejection?.diagnostic.retryAfterSeconds ?? 0;
                    const delay = Math.max(backoff, retryAfter * 1_000);
                    const retry =
                        retryable &&
                        !rejection?.diagnostic.invalidRetryAfter &&
                        attempt < MAX_ATTEMPTS &&
                        deadline - performance.now() - delay >= MIN_REQUEST_TIMEOUT_MS;

                    this.log.warn('Telegram delivery attempt failed', {
                        method,
                        attempt,
                        classification,
                        retry,
                        // Log a category only. The exception may include the token-bearing request URL.
                        ...diagnostic,
                    });

                    if (!retry) {
                        // Do not let the adapter's split-send rate-limit loop restart an exhausted chunk.
                        if (retryable || ambiguous) {
                            throw new TelegramDeliveryError(retryable ? 'exhausted' : 'ambiguous', diagnostic);
                        }

                        throw error;
                    }

                    await setTimeout(delay, undefined, { signal });
                }
            }
        } catch (error) {
            if (signal.aborted) {
                this.log.info('Telegram delivery cancelled', { method, attempt });

                throw new TelegramDeliveryError('cancelled');
            }

            throw error;
        }
    }
}
