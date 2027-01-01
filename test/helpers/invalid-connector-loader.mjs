// Test-only ESM loader, initialized with the exact built-in module to replace.
let connector;

export function initialize(data) {
    connector = data.connector;
}

export function load(url, context, nextLoad) {
    if (url === connector) {
        return {
            format: 'module',
            shortCircuit: true,
            source: 'export const createMergeryConnector = () => ({ id: "invalid", channelSessionHooks: {} });',
        };
    }

    return nextLoad(url, context);
}
