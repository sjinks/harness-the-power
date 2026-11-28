import type { IpcRendererEvent } from 'electron';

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
    showItemInFolder: (path: string): Promise<unknown> => ipcRenderer.invoke('htp:show-item', path),
    windowAction: (action: string): Promise<unknown> => ipcRenderer.invoke('htp:window-action', action),
    onMenu: (handler: (action: string) => void): (() => void) =>
        subscribe('htp:menu', (payload) => handler(String(payload))),
    onRuntime: (handler: (state: unknown) => void): (() => void) => subscribe('htp:runtime', handler),
    chatGpt: (action: string, id?: string): Promise<unknown> => ipcRenderer.invoke('htp:chatgpt', action, id),
    onChatGptChanged: (handler: () => void): (() => void) => subscribe('htp:chatgpt-changed', handler),
    onOpenPath: (handler: (path: string) => void): (() => void) =>
        subscribe('htp:open-path', (payload) => handler(String(payload))),
});
