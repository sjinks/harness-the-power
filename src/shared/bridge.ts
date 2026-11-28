import type { ChatGptAction, ChatGptStatus } from './chatgpt.js';

/** Shape of `window.htp`, the only bridge between the sandboxed renderer and the Electron shell. */
export interface HtpBridge {
    bootstrap(): Promise<{
        serverUrl: string;
        token: string;
        appVersion: string;
        platform: string;
        dataDir: string;
        rendererUrl: string;
        devMode: boolean;
        /** Workspace folder passed on the command line for this launch. */
        requestedPath?: string;
    }>;
    pickFolder(title: string): Promise<string | undefined>;
    openExternal(url: string): Promise<void>;
    showItemInFolder(path: string): Promise<void>;
    windowAction(action: 'close' | 'minimize' | 'maximize'): Promise<void>;
    onMenu(handler: (action: string) => void): () => void;
    onRuntime(handler: (state: unknown) => void): () => void;
    chatGpt(action: ChatGptAction, accountId?: string): Promise<ChatGptStatus>;
    onChatGptChanged(handler: () => void): () => void;
    /** A workspace folder passed on the command line, delivered once the window is up. */
    onOpenPath(handler: (path: string) => void): () => void;
}

export type MenuAction = 'new-session' | 'open-folder' | 'open-settings' | 'toggle-sidebar' | 'toggle-secondary';

/** Runtime lifecycle, mirrored from the shell's `RuntimeHost`. */
export type RuntimeStateView =
    | { type: 'starting' }
    | { type: 'restarting'; reason: string }
    | { type: 'stopped'; reason: string }
    | { type: 'ready'; url: string; generation: number };
