import type { BrowserEvent, BrowserRequest, BrowserState } from './browser.js';
import type { MergeryAction, MergerySettingsView } from './mergery.js';
import type { ChatGptAction, ChatGptStatus } from './chatgpt.js';

export type TerminalRequest = { id: string } & (
    | { type: 'start'; cwd?: string; cols: number; rows: number; shell?: string; inheritEnvironment?: boolean }
    | { type: 'input'; data: string }
    | { type: 'resize'; cols: number; rows: number }
    | { type: 'close' }
);

export type TerminalEvent = { id: string } & ({ type: 'data'; data: string } | { type: 'exit'; exitCode: number });

export interface ProviderKeyStatus {
    available: boolean;
    savedProviders: string[];
}
export type ProviderKeyRequest = { type: 'status' } | { type: 'update'; provider: string; key: string | null };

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
    copyText(text: string): Promise<void>;
    saveTranscript(filename: string, content: string): Promise<boolean>;
    showItemInFolder(path: string): Promise<void>;
    windowAction(action: 'close' | 'minimize' | 'maximize'): Promise<void>;
    onMenu(handler: (action: string) => void): () => void;
    onRuntime(handler: (state: unknown) => void): () => void;
    chatGpt(action: ChatGptAction, accountId?: string): Promise<ChatGptStatus>;
    onChatGptChanged(handler: () => void): () => void;
    mergery(request: MergeryAction): Promise<MergerySettingsView>;
    providerKeys(request: ProviderKeyRequest): Promise<ProviderKeyStatus>;
    browser(request: BrowserRequest): Promise<BrowserState | undefined>;
    onBrowser(handler: (event: BrowserEvent) => void): () => void;
    terminal(request: TerminalRequest): Promise<void>;
    onTerminal(handler: (event: TerminalEvent) => void): () => void;
    /** A workspace folder passed on the command line, delivered once the window is up. */
    onOpenPath(handler: (path: string) => void): () => void;
}

export type MenuAction =
    | 'new-session'
    | 'open-folder'
    | 'open-settings'
    | 'new-terminal'
    | 'toggle-terminal'
    | 'toggle-sidebar'
    | 'toggle-secondary';

/** Runtime lifecycle, mirrored from the shell's `RuntimeHost`. */
export type RuntimeStateView =
    | { type: 'starting' }
    | { type: 'restarting'; reason: string }
    | { type: 'stopped'; reason: string }
    | { type: 'ready'; url: string; generation: number };
