export const BROWSER_TAB_LIMIT = 8;

export interface BrowserState {
    id: string;
    revision: number;
    url: string;
    title: string;
    loading: boolean;
    canGoBack: boolean;
    canGoForward: boolean;
    error?: string;
    notice?: string;
}

export type BrowserRequest = { id: string } & (
    | { type: 'open' | 'state' | 'back' | 'forward' | 'reload' | 'stop' | 'focus' | 'close' }
    | { type: 'navigate'; url: string }
    | { type: 'bounds'; x: number; y: number; width: number; height: number; visible: boolean }
);

export type BrowserEvent = { type: 'state'; state: BrowserState } | { type: 'focus-address' | 'escape'; id: string };

/** Explicit web addresses only; local previews default to HTTP, other hosts to HTTPS. */
export function browserAddress(input: string): string {
    const text = input.trim();

    if (!text || text.length > 4096) {
        throw new Error('Enter an HTTP or HTTPS address (up to 4,096 characters).');
    }

    const hasScheme = /^[a-zA-Z][a-zA-Z\d+.-]*:/u.test(text) && !/^[^/:]+:\d+(?:[/?#]|$)/u.test(text);
    const local = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:[/?#]|$)/u.test(text.toLowerCase());
    let address = text;

    if (!hasScheme) {
        const scheme = local ? 'http' : 'https';
        address = `${scheme}://${text}`;
    }

    const url = new URL(address);

    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
        throw new Error('Only HTTP/HTTPS addresses without embedded credentials are supported.');
    }

    return url.href;
}
