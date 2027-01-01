import type { IpcRendererEvent } from 'electron';
import type { BrowserEvent, BrowserRequest, BrowserState } from '../shared/browser.js';
import type { ProviderKeyRequest, TerminalEvent, TerminalRequest } from '../shared/bridge.js';

import type { MergeryAction } from '../shared/mergery.js';

const { contextBridge, ipcRenderer } = require('electron') as typeof import('electron');

function subscribe(channel: string, handler: (payload: unknown) => void): () => void {
    const listener = (_event: IpcRendererEvent, payload: unknown): void => handler(payload);
    ipcRenderer.on(channel, listener);

    return (): void => {
        ipcRenderer.removeListener(channel, listener);
    };
}

// The renderer is sandboxed: this bridge is the only surface it has towards the shell.
contextBridge.exposeInMainWorld('htp', {
    bootstrap: (): Promise<unknown> => ipcRenderer.invoke('htp:bootstrap'),
    pickFolder: (title: string): Promise<unknown> => ipcRenderer.invoke('htp:pick-folder', title),
    openExternal: (url: string): Promise<unknown> => ipcRenderer.invoke('htp:open-external', url),
    copyText: (text: string): Promise<void> => ipcRenderer.invoke('htp:copy-text', text),
    saveTranscript: (filename: string, content: string): Promise<boolean> =>
        ipcRenderer.invoke('htp:save-transcript', filename, content),
    showItemInFolder: (path: string): Promise<unknown> => ipcRenderer.invoke('htp:show-item', path),
    windowAction: (action: string): Promise<unknown> => ipcRenderer.invoke('htp:window-action', action),
    onMenu: (handler: (action: string) => void): (() => void) =>
        subscribe('htp:menu', (payload) => handler(String(payload))),
    onRuntime: (handler: (state: unknown) => void): (() => void) => subscribe('htp:runtime', handler),
    chatGpt: (action: string, id?: string): Promise<unknown> => ipcRenderer.invoke('htp:chatgpt', action, id),
    onChatGptChanged: (handler: () => void): (() => void) => subscribe('htp:chatgpt-changed', handler),
    mergery: (request: MergeryAction): Promise<unknown> => ipcRenderer.invoke('htp:mergery', request),
    providerKeys: (request: ProviderKeyRequest): Promise<unknown> => ipcRenderer.invoke('htp:provider-keys', request),
    browser: (request: BrowserRequest): Promise<BrowserState | undefined> => ipcRenderer.invoke('htp:browser', request),
    onBrowser: (handler: (event: BrowserEvent) => void): (() => void) =>
        subscribe('htp:browser-event', (payload) => handler(payload as BrowserEvent)),
    terminal: (request: TerminalRequest): Promise<void> => ipcRenderer.invoke('htp:terminal', request),
    onTerminal: (handler: (event: TerminalEvent) => void): (() => void) =>
        subscribe('htp:terminal-event', (payload) => handler(payload as TerminalEvent)),
    onOpenPath: (handler: (path: string) => void): (() => void) =>
        subscribe('htp:open-path', (payload) => handler(String(payload))),
});
