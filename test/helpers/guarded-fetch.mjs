// A runtime fixture may use local protocol servers, but must not contact real providers.
export const EXTERNAL_FETCH_MARKER = 'Unexpected external fetch in runtime fixture:';
const { Request } = globalThis;
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);

export function guardFetch(fetchImpl, report) {
    return async (input, init) => {
        const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);

        if (url.protocol === 'data:') {
            return fetchImpl(input, init);
        }

        if (!['http:', 'https:'].includes(url.protocol) || !loopback.has(url.hostname)) {
            // Report origin only: never print credentials, query parameters or the request body.
            const message = `${EXTERNAL_FETCH_MARKER} ${url.origin}`;
            report(message);

            throw new Error(message);
        }

        // A permitted loopback endpoint must not redirect the underlying fetch to a live host.
        const redirect = init?.redirect ?? (input instanceof Request ? input.redirect : 'follow');

        return fetchImpl(input, { ...init, redirect: redirect === 'follow' ? 'error' : redirect });
    };
}
