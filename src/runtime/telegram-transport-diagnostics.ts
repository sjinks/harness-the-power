import type { TelegramDeliveryDiagnosticReason } from '../shared/telegram.js';

/** Only return fixed, non-sensitive categories. Never serialize a fetch error:
 * its message, cause and other properties may contain private request URLs. */
function codeReason(code: unknown): TelegramDeliveryDiagnosticReason | undefined {
    switch (code) {
        case 'ENOTFOUND':
        case 'EAI_AGAIN':
        case 'EAI_FAIL':
            return 'dns';
        case 'ECONNREFUSED':
            return 'connection-refused';
        case 'ECONNRESET':
        case 'ECONNABORTED':
        case 'EPIPE':
            return 'connection-reset';
        case 'ENETUNREACH':
        case 'EHOSTUNREACH':
        case 'EHOSTDOWN':
            return 'network-unreachable';
        case 'UND_ERR_CONNECT_TIMEOUT':
            return 'connect-timeout';
        case 'UND_ERR_HEADERS_TIMEOUT':
        case 'UND_ERR_BODY_TIMEOUT':
            return 'response-timeout';
        case 'ETIMEDOUT':
            return 'timeout';
        case 'UND_ERR_SOCKET':
            return 'socket';
        case 'UND_ERR_ABORTED':
            return 'transport-aborted';
        case 'CERT_HAS_EXPIRED':
        case 'CERT_NOT_YET_VALID':
        case 'DEPTH_ZERO_SELF_SIGNED_CERT':
        case 'SELF_SIGNED_CERT_IN_CHAIN':
        case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
        case 'UNABLE_TO_GET_ISSUER_CERT':
        case 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY':
        case 'ERR_TLS_CERT_ALTNAME_INVALID':
        case 'ERR_TLS_HANDSHAKE_TIMEOUT':
        case 'ERR_SSL_WRONG_VERSION_NUMBER':
        case 'ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE':
            return 'tls';
        default:
            return undefined;
    }
}

function ownValue(value: object, key: string): unknown {
    // Do not invoke accessors on an arbitrary cause object.
    return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function appendAggregateCauses(error: Error, pending: unknown[]): void {
    if (!(error instanceof AggregateError)) {
        return;
    }

    const errors = ownValue(error, 'errors');

    if (!Array.isArray(errors)) {
        return;
    }

    for (let index = 0; index < Math.min(errors.length, 4); index++) {
        pending.push(ownValue(errors, String(index)));
    }
}

function nestedReason(error: Error): TelegramDeliveryDiagnosticReason | undefined {
    const pending: unknown[] = [error];
    const visited = new Set<Error>();
    const reasons = new Set<TelegramDeliveryDiagnosticReason>();

    // Undici can nest system errors in TypeError.cause or AggregateError.errors.
    // Bound the inspection even if causes are cyclic or have many entries.
    for (let remaining = 8; pending.length && remaining > 0; remaining--) {
        const current = pending.shift();

        if (!(current instanceof Error) || visited.has(current)) {
            continue;
        }

        visited.add(current);
        const reason = codeReason(ownValue(current, 'code'));

        if (reason) {
            reasons.add(reason);
        }

        pending.push(ownValue(current, 'cause'));

        appendAggregateCauses(current, pending);
    }

    return reasons.size > 1 ? 'transport-multiple' : reasons.values().next().value;
}

export function unconfirmedResponseReason(error: unknown): TelegramDeliveryDiagnosticReason {
    try {
        const original = error instanceof Error ? ownValue(error, 'originalError') : undefined;
        const cause = original instanceof Error ? original : error;

        switch (cause instanceof Error ? cause.name : undefined) {
            case 'TimeoutError':
                return 'timeout';
            case 'AbortError':
                return 'transport-aborted';
            case 'SyntaxError':
                return 'invalid-json';
            case 'TypeError':
                return cause instanceof Error ? (nestedReason(cause) ?? 'transport') : 'transport';
            default:
                return cause instanceof Error ? (nestedReason(cause) ?? 'unexpected-response') : 'unexpected-response';
        }
    } catch {
        // A diagnostic must never mask the original ambiguous delivery.
        return 'unexpected-response';
    }
}
