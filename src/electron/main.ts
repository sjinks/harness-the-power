import { BrowserWindow, Menu, app, clipboard, dialog, ipcMain, protocol, safeStorage, session, shell } from 'electron';
import { existsSync, readFileSync, renameSync, statSync, watch, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '../runtime/log.js';
import { RuntimeHost, type RuntimeState } from './runtime-process.js';
import { ChatGptAccounts } from './chatgpt-accounts.js';
import type { ProtectedStorage } from './protected-storage.js';
import { MergeryClient, MergeryError } from './mergery.js';
import { ProviderKeys } from './provider-keys.js';
import { BrowserTabs } from './browser.js';
import { TerminalSessions } from './terminal.js';
import { contextMenuItems } from './context-menu.js';

const APP_SCHEMA = 'app';
const APP_HOST = 'harness';
const APP_ORIGIN = `${APP_SCHEMA}://${APP_HOST}`;
/** Vite dev server URL; when unset the packaged renderer is served from the `app://` scheme. */
const DEV_RENDERER_URL = process.env.HTP_RENDERER_URL;
const offscreen = process.env.HTP_OFFSCREEN === '1';
function dirname(path: string): string {
    return path.slice(0, path.lastIndexOf(sep));
}

const here = dirname(fileURLToPath(import.meta.url));
// The cyan circuit mark from the welcome screen, exported as a native icon.
const APP_ICON_PATH = join(app.getAppPath(), 'assets', 'icon.png');

const MIME_TYPES: Record<string, string> = {
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.ttf': 'font/ttf',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
};

/** defense in depth behind the `<meta>` CSP in index.html. */
const CONTENT_SECURITY_POLICY = [
    "default-src 'self'",
    // The Monaco AMD loader builds a blob worker that imports the worker script.
    "script-src 'self' blob:",
    // Monaco injects inline styles.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "worker-src 'self' blob:",
    // The Mastra runtime listens on a random loopback port; the Vite dev server is allowed for HMR.
    "connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'self'",
].join('; ');

/** A workspace folder given on the command line, e.g. `electron . ~/project` or `harness-the-power .`. */
function workspaceArgument(argv: string[] = process.argv): string | undefined {
    const args = argv.slice(app.isPackaged ? 1 : 2);
    const candidate = args.find((arg) => !arg.startsWith('-') && (arg === '.' || isAbsolute(arg)));
    if (!candidate) {
        return undefined;
    }
    const path = resolve(app.getAppPath(), candidate);
    return existsSync(path) && statSync(path).isDirectory() ? path : undefined;
}

/** Folder requested on launch; handed to the renderer with its bootstrap information. */
const requestedPath = workspaceArgument();

interface WindowState {
    bounds: { x?: number; y?: number; width: number; height: number };
    maximized: boolean;
}

const windowStateFile = (): string => join(app.getPath('userData'), 'window-state.json');

function loadWindowState(): WindowState {
    try {
        return JSON.parse(readFileSync(windowStateFile(), 'utf8')) as WindowState;
    } catch {
        return { bounds: { width: 1440, height: 900 }, maximized: false };
    }
}

function saveWindowState(window: BrowserWindow): void {
    if (window.isMinimized() && !window.isMaximized()) {
        return;
    }
    const state: WindowState = { bounds: window.getBounds(), maximized: window.isMaximized() };
    try {
        writeFileSync(windowStateFile(), JSON.stringify(state));
    } catch {
        // Window state is a convenience; ignore write failures.
    }
}

let runtimeHost: RuntimeHost | undefined;
let mainWindow: BrowserWindow | undefined;
const terminals = new TerminalSessions();
const browsers = new BrowserTabs();

function lockUserData(): boolean {
    const override = process.env.HTP_USER_DATA_DIR;
    if (override) {
        app.setPath('userData', override);
    } else if (process.platform === 'linux') {
        const legacy = app.getPath('userData');
        const dataDir = join(app.getPath('appData'), 'harness-the-power');
        if (!existsSync(dataDir) && existsSync(legacy)) {
            // A previous version may still be using the SQLite database in the old profile.
            if (!app.requestSingleInstanceLock()) {
                return false;
            }
            app.releaseSingleInstanceLock();
            if (!existsSync(dataDir)) {
                renameSync(legacy, dataDir);
            }
        }
        app.setPath('userData', dataDir);
    }
    return app.requestSingleInstanceLock();
}

/** Latest runtime state; kept across windows and renderer reloads. */
let runtimeState: RuntimeState = { type: 'starting' };

function openExternalUrl(url: string): void {
    // Only let the browser handle web links; anything else would be a request from page content.
    if (/^https?:\/\//u.test(url.toLowerCase())) {
        void shell.openExternal(url);
    }
}

function hardenSession(): void {
    // The renderer never needs ambient device or filesystem permissions.
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
}

function createWindow(rendererUrl: string): BrowserWindow {
    const state = loadWindowState();
    const window = new BrowserWindow({
        ...state.bounds,
        minWidth: 940,
        minHeight: 600,
        show: false,
        backgroundColor: '#07090d',
        title: 'Harness the Power',
        icon: APP_ICON_PATH,
        autoHideMenuBar: false,
        webPreferences: {
            preload: resolve(here, 'preload.cjs'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webviewTag: false,
            spellcheck: true,
            ...(offscreen ? { offscreen: true } : {}),
        },
    });
    if (state.maximized) {
        window.maximize();
    }
    // With `HTP_OFFSCREEN=1` the window never appears and the page renders offscreen instead. The end-to-end test runs
    // this way, so that it neither disturbs the desktop nor picks up input meant for another window.
    if (offscreen) {
        window.webContents.setFrameRate(30);
    } else {
        window.once('ready-to-show', () => window.show());
    }
    window.on('close', () => saveWindowState(window));
    const owner = window.webContents.id;
    window.webContents.once('destroyed', () => {
        terminals.closeFor(owner);
        browsers.closeFor(owner);
    });
    window.webContents.on('did-start-navigation', (event) => {
        if (event.isMainFrame && !event.isSameDocument) {
            terminals.closeFor(owner);
            browsers.closeFor(owner);
        }
    });
    window.webContents.setWindowOpenHandler(({ url }) => {
        openExternalUrl(url);
        return { action: 'deny' };
    });
    window.webContents.on('context-menu', (_event, params) => {
        const items = contextMenuItems(params, rendererUrl, (text) => {
            void clipboard
                .writeText(text)
                .catch((error: unknown) => console.error('[htp] Could not copy the link:', error));
        });
        if (items.length > 0) {
            Menu.buildFromTemplate(items).popup({ window, x: params.x, y: params.y });
        }
    });
    window.webContents.on('will-navigate', (event, url) => {
        if (new URL(url).host !== new URL(rendererUrl).host) {
            event.preventDefault();
            openExternalUrl(url);
        }
    });
    window.webContents.on('render-process-gone', (_event, details) => {
        terminals.closeFor(owner);
        browsers.closeFor(owner);
        console.error(`[htp] Renderer gone: ${details.reason} (${details.exitCode})`);
    });
    void window.loadURL(rendererUrl);
    return window;
}

function buildMenu(): Menu {
    const send = (action: string): void => BrowserWindow.getAllWindows()[0]?.webContents.send('htp:menu', action);
    const template: Electron.MenuItemConstructorOptions[] = [
        ...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []),
        {
            label: '&File',
            submenu: [
                { label: 'New &Session', accelerator: 'CmdOrCtrl+N', click: () => send('new-session') },
                { label: 'Open &Folder…', accelerator: 'CmdOrCtrl+O', click: () => send('open-folder') },
                { type: 'separator' },
                { label: '&Settings', accelerator: 'CmdOrCtrl+,', click: () => send('open-settings') },
                { type: 'separator' },
                { role: 'close', label: '&Close Window' },
            ],
        },
        {
            label: '&Edit',
            submenu: [
                { role: 'undo' },
                { role: 'redo' },
                { type: 'separator' },
                { role: 'cut' },
                { role: 'copy' },
                { role: 'paste' },
                { role: 'selectAll' },
            ],
        },
        {
            label: '&View',
            submenu: [
                { label: 'Toggle &Primary Sidebar', accelerator: 'CmdOrCtrl+B', click: () => send('toggle-sidebar') },
                {
                    label: 'Toggle Se&condary Sidebar',
                    accelerator: 'CmdOrCtrl+Alt+B',
                    click: () => send('toggle-secondary'),
                },
                { type: 'separator' },
                { role: 'resetZoom' },
                { role: 'zoomIn' },
                { role: 'zoomOut' },
                { type: 'separator' },
                { role: 'togglefullscreen' },
                { role: 'toggleDevTools' },
                { role: 'reload' },
            ],
        },
        {
            label: '&Terminal',
            submenu: [
                { label: '&Toggle Terminal', click: () => send('toggle-terminal') },
                { label: '&New Terminal', click: () => send('new-terminal') },
            ],
        },
        {
            label: '&Help',
            submenu: [
                {
                    label: 'Open &Logs Folder',
                    click: () => {
                        void shell.openPath(join(app.getPath('userData'), 'logs'));
                    },
                },
                {
                    label: '&Documentation',
                    click: () => openExternalUrl('https://github.com/sjinks/harness-the-power'),
                },
            ],
        },
    ];
    // Electron builds the menu from the template; the rule cannot see that as construction.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
    return Menu.buildFromTemplate(template);
}

function sendToRenderer(channel: string, payload: unknown): void {
    for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) {
            window.webContents.send(channel, payload);
        }
    }
}

function isTrusted(event: Electron.IpcMainInvokeEvent): boolean {
    // Two references to the same frame are not the same object, so frames are told apart by their routing ids.
    const frame = event.senderFrame;
    const main = mainWindow?.webContents.mainFrame;
    if (frame === null || !main) {
        return false;
    }
    return frame.processId === main.processId && frame.routingId === main.routingId;
}

function registerIpc(
    chatGpt: ChatGptAccounts,
    providerKeys: ProviderKeys,
    mergery: MergeryClient,
    rendererUrl: string,
): void {
    runtimeHost?.onState((state) => {
        runtimeState = state;
        sendToRenderer('htp:runtime', state satisfies RuntimeState);
    });
    ipcMain.handle('htp:bootstrap', (): unknown => ({
        serverUrl: runtimeState.url ?? '',
        token: runtimeState.token ?? '',
        requestedPath: requestedPath,
        appVersion: app.getVersion(),
        platform: process.platform,
        dataDir: app.getPath('userData'),
        rendererUrl: DEV_RENDERER_URL ?? APP_ORIGIN,
        devMode: DEV_RENDERER_URL !== undefined,
    }));
    const renderer = new URL(rendererUrl);
    ipcMain.handle('htp:copy-text', async (event, text: unknown): Promise<void> => {
        const source = URL.parse(event.senderFrame?.url ?? '');
        if (!isTrusted(event) || source?.protocol !== renderer.protocol || source.host !== renderer.host) {
            throw new Error('The clipboard is available only from the app window.');
        }
        if (typeof text !== 'string') {
            throw new TypeError('Expected text to copy.');
        }
        await clipboard.writeText(text);
    });
    ipcMain.handle('htp:save-transcript', async (event, filename: unknown, content: unknown): Promise<boolean> => {
        const source = URL.parse(event.senderFrame?.url ?? '');
        if (
            !isTrusted(event) ||
            source?.protocol !== renderer.protocol ||
            source.host !== renderer.host ||
            !mainWindow
        ) {
            throw new Error('Transcript export is available only from the app window.');
        }
        if (typeof filename !== 'string' || typeof content !== 'string') {
            throw new TypeError('Expected a filename and transcript text.');
        }
        let title = 'Export conversation';
        const lowerFilename = filename.toLowerCase();
        if (lowerFilename.endsWith('-debug.json')) {
            title = 'Export session diagnostics';
        } else if (lowerFilename.endsWith('.json')) {
            title = 'Export context';
        }
        let filters = [{ name: 'Markdown', extensions: ['md'] }];
        if (lowerFilename.endsWith('.jsonl')) {
            filters = [{ name: 'JSON Lines', extensions: ['jsonl'] }];
        } else if (lowerFilename.endsWith('.json')) {
            filters = [{ name: 'JSON', extensions: ['json'] }];
        }
        const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
            title,
            defaultPath: join(app.getPath('downloads'), basename(filename)),
            filters,
        });
        if (canceled || !filePath) {
            return false;
        }
        await writeFile(filePath, content, 'utf8');
        return true;
    });
    ipcMain.handle('htp:browser', (event, payload: unknown): unknown => {
        const source = URL.parse(event.senderFrame?.url ?? '');
        if (
            !isTrusted(event) ||
            !mainWindow ||
            source?.protocol !== renderer.protocol ||
            source.host !== renderer.host
        ) {
            throw new Error('Browser controls are available only from the app window.');
        }
        return browsers.handle(event.sender, mainWindow, payload);
    });
    ipcMain.handle('htp:terminal', (event, payload: unknown): void => {
        const source = URL.parse(event.senderFrame?.url ?? '');
        if (!isTrusted(event) || source?.protocol !== renderer.protocol || source.host !== renderer.host) {
            throw new Error('The terminal is available only from the app window.');
        }
        terminals.handle(event.sender, payload);
    });
    ipcMain.handle('htp:pick-folder', async (event, title: unknown): Promise<unknown> => {
        if (!isTrusted(event) || !mainWindow) {
            return undefined;
        }
        const result = await dialog.showOpenDialog(mainWindow, {
            title: typeof title === 'string' && title.trim() !== '' ? title : 'Open folder',
            properties: ['openDirectory'],
        });
        return result.canceled ? undefined : result.filePaths[0];
    });
    ipcMain.handle('htp:open-external', (event, url: unknown): unknown => {
        if (isTrusted(event) && typeof url === 'string') {
            openExternalUrl(url);
        }
        return undefined;
    });
    ipcMain.handle('htp:show-item', (event, path: unknown): unknown => {
        if (isTrusted(event) && typeof path === 'string' && path.startsWith('/')) {
            shell.showItemInFolder(path);
        }
        return undefined;
    });
    ipcMain.handle('htp:chatgpt', async (event, action: unknown, id: unknown) => {
        if (!isTrusted(event)) {
            throw new Error('ChatGPT account settings are available only from the main window.');
        }
        const accountId = typeof id === 'string' ? id : undefined;
        switch (action) {
            case 'sign-in':
                await chatGpt.signIn(accountId);
                break;
            case 'select':
                if (!accountId) {
                    throw new Error('Choose a ChatGPT account.');
                }
                await chatGpt.select(accountId);
                break;
            case 'sign-out':
                await chatGpt.signOut();
                break;
            case 'cancel':
                chatGpt.cancel();
                break;
            case 'status':
                break;
            default:
                throw new Error('Unknown ChatGPT account action.');
        }
        return chatGpt.status();
    });
    ipcMain.handle('htp:mergery', (event, request: unknown) => {
        if (!isTrusted(event)) {
            throw new Error('Mergery is available only from the main window.');
        }
        return mergery.handle(request);
    });
    ipcMain.handle('htp:provider-keys', (event, request: unknown) => {
        if (!isTrusted(event)) {
            throw new Error('Provider API keys are available only from the main window.');
        }
        const action = request as { type?: unknown; provider?: unknown; key?: unknown } | null | undefined;
        if (action?.type === 'status') {
            return providerKeys.status();
        }
        if (action?.type === 'update') {
            return providerKeys.update(action.provider, action.key);
        }
        throw new Error('Unknown provider API key action.');
    });
    ipcMain.handle('htp:window-action', (event, action: unknown): unknown => {
        if (!isTrusted(event) || !mainWindow || mainWindow.isDestroyed()) {
            return undefined;
        }
        if (action === 'close') {
            mainWindow.close();
        } else if (action === 'minimize') {
            mainWindow.minimize();
        } else if (action === 'maximize') {
            if (mainWindow.isMaximized()) {
                mainWindow.unmaximize();
            } else {
                mainWindow.maximize();
            }
        }
        return undefined;
    });
}

async function startApp(): Promise<void> {
    app.enableSandbox();
    protocol.registerSchemesAsPrivileged([
        {
            scheme: APP_SCHEMA,
            privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
        },
    ]);
    await app.whenReady();
    app.setAppUserModelId('dev.harness-the-power');
    app.dock?.setIcon(APP_ICON_PATH);

    const uiDir = resolve(here, '..', '..', 'ui');
    protocol.handle(APP_SCHEMA, async (request) => {
        const url = new URL(request.url);
        const relative = decodeURIComponent(url.pathname) === '/' ? '/index.html' : decodeURIComponent(url.pathname);
        const file = resolve(uiDir, `.${relative}`);
        if (!file.startsWith(`${uiDir}${sep}`) || !existsSync(file)) {
            return new Response('Not found', { status: 404 });
        }
        return new Response(readFileSync(file), {
            headers: {
                'Content-Type': MIME_TYPES[extname(file)] ?? 'application/octet-stream',
                'Content-Security-Policy': CONTENT_SECURITY_POLICY,
            },
        });
    });

    const rendererUrl = DEV_RENDERER_URL ?? APP_ORIGIN;
    const protectedStorage: ProtectedStorage = {
        async isAvailable() {
            return (
                (await safeStorage.isAsyncEncryptionAvailable()) &&
                (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')
            );
        },
        encrypt: (value) => safeStorage.encryptStringAsync(value),
        decrypt: (value) => safeStorage.decryptStringAsync(value),
    };
    const chatGpt = new ChatGptAccounts(
        join(app.getPath('userData'), 'chatgpt-accounts.enc'),
        protectedStorage,
        async (url) => {
            try {
                await shell.openExternal(url);
            } catch {
                throw new Error('Could not open the browser for ChatGPT sign-in.');
            }
        },
        (modelsChanged) => {
            if (modelsChanged) {
                runtimeHost?.chatGptChanged();
            }
            sendToRenderer('htp:chatgpt-changed', undefined);
        },
    );
    const runtime = new RuntimeHost({
        entry: resolve(here, '..', 'runtime', 'main.js'),
        // `URL.origin` is "null" for custom schemes, so the app origin is assembled from its parts.
        env: {
            ...process.env,
            HTP_APP_ROOT: app.getAppPath(),
            HTP_DATA_DIR: app.getPath('userData'),
            HTP_RENDERER_ORIGIN: DEV_RENDERER_URL ? new URL(DEV_RENDERER_URL).origin : APP_ORIGIN,
        },
        logFile: join(app.getPath('userData'), 'logs', 'runtime.log'),
        chatGptAccess: () => chatGpt.access(),
    });
    const providerKeys = new ProviderKeys(
        join(app.getPath('userData'), 'provider-keys.enc'),
        protectedStorage,
        (keys) => runtime.setProviderKeys(keys),
    );

    const mergeryLog = createLogger('mergery', {}, (line) => runtime.writeLog(line));
    const mergery = new MergeryClient(
        join(app.getPath('userData'), 'mergery.enc'),
        protectedStorage,
        async (input, signal, preferences, onEvent, conversationKey, globalInstructions, scratchKey) => {
            const state = runtimeState;
            if (state.type !== 'ready') {
                throw new Error('The runtime is unavailable.');
            }
            const response = await fetch(new URL('/htp/mergery/reply', state.url), {
                method: 'POST',
                headers: { Authorization: `Bearer ${state.token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ input, ...preferences, conversationKey, globalInstructions, scratchKey }),
                redirect: 'error',
                signal,
            });
            if (!response.ok) {
                mergeryLog.warn('Mergery runtime request rejected', { status: response.status });
                if (response.status === 400) {
                    throw new MergeryError(
                        'Invalid Mergery assignment settings. Check the selected agent settings.',
                        400,
                    );
                }
                if (response.status === 503) {
                    throw new MergeryError('Configure a default model in Harness before enabling automatic replies.');
                }
                if (response.status === 424) {
                    throw new MergeryError(
                        'Could not open Mergery Scratch. Check that the folder is available in app storage.',
                    );
                }
                if (response.status === 422) {
                    throw new MergeryError('The selected Mergery model is unavailable. Choose another model.');
                }
                throw new MergeryError('The configured model could not generate a complete Mergery reply.');
            }
            if (!response.body) {
                throw new MergeryError('Harness could not open the assignment session.');
            }
            const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
            let buffer = '';
            let answer: string | undefined;
            try {
                for (;;) {
                    const { value, done } = await reader.read();
                    if (done) {
                        break;
                    }
                    buffer += value;
                    let boundary = buffer.indexOf('\n');
                    while (boundary >= 0) {
                        const event = JSON.parse(
                            buffer.slice(0, boundary),
                        ) as import('../shared/mergery.js').MergeryRunEvent;
                        buffer = buffer.slice(boundary + 1);
                        onEvent(event);
                        if (event.type === 'done') {
                            answer = event.text;
                        }
                        if (event.type === 'error') {
                            throw new MergeryError(
                                event.message ??
                                    'No reply was handed back by the Harness session. Open it to continue, or prepare a reply from its saved output.',
                            );
                        }
                        boundary = buffer.indexOf('\n');
                    }
                }
                if (answer !== undefined) {
                    return answer;
                }
                throw new MergeryError('The assignment session disconnected.');
            } finally {
                await reader.cancel().catch(() => undefined);
                reader.releaseLock();
            }
        },
        () => runtimeState.type === 'ready',
        mergeryLog,
    );

    hardenSession();
    runtimeHost = runtime;
    if (DEV_RENDERER_URL) {
        // Development: the runtime is rebuilt in the background, so its new code runs as soon as it is on disk.
        let timer: NodeJS.Timeout | undefined;
        const rebuilt = watch(resolve(here, '..', 'runtime'), { recursive: true }, () => {
            clearTimeout(timer);
            timer = setTimeout(() => runtime.restart('The runtime was rebuilt'), 500);
        });
        app.once('before-quit', () => rebuilt.close());
    }
    mainWindow = createWindow(rendererUrl);
    registerIpc(chatGpt, providerKeys, mergery, rendererUrl);
    app.once('before-quit', () => mergery.close());
    void mergery.restore();
    app.once('before-quit', () => chatGpt.cancel());
    Menu.setApplicationMenu(buildMenu());
    runtime.start();
    void providerKeys.restore().catch(() => console.warn('Could not restore saved provider API keys.'));
    app.on('activate', () => {
        // macOS keeps the app alive without windows; re-open one on demand.
        if (BrowserWindow.getAllWindows().length === 0 && runtimeHost) {
            mainWindow = createWindow(rendererUrl);
        }
    });
}

async function launch(): Promise<void> {
    if (lockUserData()) {
        await startApp();
    } else {
        app.quit();
    }
}

void launch().catch((error: unknown) => {
    console.error('[htp] Failed to start the shell:', error);
    app.exit(1);
});

// Launching the app again with a folder opens that folder in the running window.
app.on('second-instance', (_event, argv) => {
    const path = workspaceArgument(argv);
    if (path) {
        sendToRenderer('htp:open-path', path);
    }
    for (const window of BrowserWindow.getAllWindows()) {
        if (window.isMinimized()) {
            window.restore();
        }
        window.focus();
    }
});

// The runtime outlives the window. Keep Electron alive while it removes workspace containers.
let runtimeStopped = false;
let stoppingRuntime = false;
app.on('will-quit', (event) => {
    if (!runtimeHost || runtimeStopped) {
        return;
    }
    event.preventDefault();
    if (!stoppingRuntime) {
        stoppingRuntime = true;
        void runtimeHost.stop().finally(() => {
            runtimeStopped = true;
            app.quit();
        });
    }
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});
