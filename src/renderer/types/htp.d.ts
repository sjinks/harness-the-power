import type { HtpBridge } from '../../shared/bridge';

declare global {
    interface Window {
        /** Exposed by the sandboxed preload script; undefined outside Electron. */
        htp?: HtpBridge;
    }
}

export {};
