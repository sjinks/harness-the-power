const PREFIX = 'htp-follow-up-';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

export function queuedMessageId(): string {
    return PREFIX + globalThis.crypto.randomUUID();
}

export function isQueuedMessageId(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        value.length === PREFIX.length + 36 &&
        value.startsWith(PREFIX) &&
        UUID.test(value.slice(PREFIX.length))
    );
}
