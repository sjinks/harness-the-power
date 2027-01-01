import { type BrowserWindow, type WebContents, WebContentsView, session } from 'electron';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
    BROWSER_TAB_LIMIT,
    type BrowserEvent,
    type BrowserRequest,
    type BrowserState,
    browserAddress,
} from '../shared/browser.js';

const coordinate = z.number().min(-32768).max(32768);
const dimension = z.number().min(0).max(32768);
const requestSchema: z.ZodType<BrowserRequest> = z.discriminatedUnion('type', [
    z.object({ id: z.uuid(), type: z.enum(['open', 'state', 'back', 'forward', 'reload', 'stop', 'focus', 'close']) }),
    z.object({ id: z.uuid(), type: z.literal('navigate'), url: z.string().max(4096) }),
    z.object({
        id: z.uuid(),
        type: z.literal('bounds'),
        x: coordinate,
        y: coordinate,
        width: dimension,
        height: dimension,
        visible: z.boolean(),
    }),
]);

interface BrowserTab {
    owner: WebContents;
    window: BrowserWindow;
    view: WebContentsView;
    contents: WebContents;
    partition: Electron.Session;
    state: BrowserState;
    navigation: number;
}

/** Unprivileged browsing in a separate, nonpersistent partition with no preload or application bridge. */
export class BrowserTabs {
    readonly #tabs = new Map<string, BrowserTab>();

    public handle(owner: WebContents, window: BrowserWindow, payload: unknown): BrowserState | undefined {
        const request = requestSchema.parse(payload);
        let tab = this.#tabs.get(request.id);

        if (request.type === 'open') {
            if (tab && tab.owner !== owner) {
                throw new Error('This browser belongs to another window.');
            }

            tab ??= this.#open(owner, window, request.id);

            return tab.state;
        }

        if (tab?.owner !== owner) {
            if (request.type === 'close' || request.type === 'bounds') {
                return undefined;
            }

            throw new Error('This browser tab is no longer available. Reopen it.');
        }

        const contents = tab.contents;

        switch (request.type) {
            case 'state':
                return tab.state;
            case 'close':
                this.#close(tab);

                return undefined;
            case 'bounds': {
                if (!request.visible || request.width === 0 || request.height === 0) {
                    tab.view.setVisible(false);

                    return undefined;
                }

                const scale = owner.getZoomFactor();
                const [width, height] = window.getContentSize();
                const x = Math.max(0, Math.min(width, Math.round(request.x * scale)));
                const y = Math.max(0, Math.min(height, Math.round(request.y * scale)));
                tab.view.setBounds({
                    x,
                    y,
                    width: Math.max(0, Math.min(width - x, Math.round(request.width * scale))),
                    height: Math.max(0, Math.min(height - y, Math.round(request.height * scale))),
                });
                tab.view.setVisible(true);

                return undefined;
            }
            case 'navigate':
                this.#load(tab, browserAddress(request.url));
                break;
            case 'back':
                if (contents.navigationHistory.canGoBack()) {
                    tab.navigation += 1;
                    this.#publish(tab, { loading: true, error: undefined, notice: undefined });
                    contents.navigationHistory.goBack();
                }

                break;
            case 'forward':
                if (contents.navigationHistory.canGoForward()) {
                    tab.navigation += 1;
                    this.#publish(tab, { loading: true, error: undefined, notice: undefined });
                    contents.navigationHistory.goForward();
                }

                break;
            case 'reload':
                if (tab.state.url) {
                    if (tab.state.error || contents.getURL() !== tab.state.url) {
                        this.#load(tab, tab.state.url);
                    } else {
                        tab.navigation += 1;
                        this.#publish(tab, { loading: true, error: undefined, notice: undefined });
                        contents.reload();
                    }
                }

                break;
            case 'stop':
                tab.navigation += 1;
                contents.stop();
                this.#publish(tab, { loading: false, error: undefined });
                break;
            case 'focus':
                contents.focus();
                break;
            default:
                throw new Error('Unsupported browser request.');
        }

        return tab.state;
    }

    public closeFor(owner: number): void {
        for (const tab of this.#tabs.values()) {
            if (tab.owner.id === owner) {
                this.#close(tab);
            }
        }
    }

    #open(owner: WebContents, window: BrowserWindow, id: string): BrowserTab {
        if ([...this.#tabs.values()].filter((tab) => tab.owner === owner).length >= BROWSER_TAB_LIMIT) {
            throw new Error('Close an existing browser before opening more than eight tabs.');
        }

        const isolated = session.fromPartition(`htp-browser-${randomUUID()}`);
        isolated.setPermissionCheckHandler(() => false);
        const view = new WebContentsView({
            webPreferences: {
                session: isolated,
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
                webviewTag: false,
                webSecurity: true,
                allowRunningInsecureContent: false,
                navigateOnDragDrop: false,
            },
        });

        view.setVisible(false);
        window.contentView.addChildView(view);
        const tab: BrowserTab = {
            owner,
            window,
            view,
            contents: view.webContents,
            partition: isolated,
            navigation: 0,
            state: {
                id,
                revision: 0,
                url: '',
                title: 'Browser',
                loading: false,
                canGoBack: false,
                canGoForward: false,
            },
        };

        this.#tabs.set(id, tab);
        const contents = view.webContents;
        isolated.setPermissionRequestHandler((_contents, permission, callback) => {
            callback(false);
            this.#publish(tab, {
                notice: `Permission denied: ${permission}. Browser tabs do not receive device, location, clipboard or notification permissions.`,
            });
        });
        isolated.webRequest.onBeforeRequest((details, callback) => {
            const protocol = URL.parse(details.url)?.protocol;
            callback({
                cancel: !protocol || !['http:', 'https:', 'ws:', 'wss:', 'data:', 'blob:', 'about:'].includes(protocol),
            });
        });
        isolated.on('will-download', (event) => {
            event.preventDefault();
            this.#publish(tab, {
                notice: 'Downloads are blocked in the integrated browser. Use your regular browser to download files.',
            });
        });
        contents.setWindowOpenHandler(() => {
            this.#publish(tab, {
                notice: 'Popups and new-window links are blocked. Paste the link into this address bar to open it here.',
            });

            return { action: 'deny' };
        });

        const navigation = (event: Electron.Event, url: string): void => {
            try {
                browserAddress(url);
            } catch {
                event.preventDefault();
                this.#publish(tab, {
                    notice: 'Navigation blocked: only HTTP and HTTPS pages are supported. External applications are never opened by page content.',
                });
            }
        };

        contents.on('will-frame-navigate', (event) => {
            if (event.isMainFrame) {
                navigation(event, event.url);
            } else {
                const protocol = URL.parse(event.url)?.protocol;

                if (!protocol || !['http:', 'https:', 'about:', 'blob:', 'data:'].includes(protocol)) {
                    event.preventDefault();
                    this.#publish(tab, { notice: 'A frame navigation to an unsupported scheme was blocked.' });
                }
            }
        });
        contents.on('will-redirect', navigation);
        contents.on('did-start-loading', () => this.#publish(tab, { loading: true }));
        contents.on('did-stop-loading', () => this.#publish(tab, { loading: false }));
        contents.on('did-navigate', (_event, url) => this.#publish(tab, { url, error: undefined }));
        contents.on('did-navigate-in-page', (_event, url, mainFrame) => {
            if (mainFrame) {
                this.#publish(tab, { url });
            }
        });
        contents.on('page-title-updated', (_event, title) => this.#publish(tab, { title }));
        contents.on('did-fail-load', (_event, code, description, url, mainFrame) => {
            if (mainFrame && code !== -3) {
                this.#publish(tab, {
                    url,
                    loading: false,
                    error: `Page loading failed: ${description} (${code}). Check the address or start the development server, then reload.`,
                });
            }
        });
        contents.on('render-process-gone', () =>
            this.#publish(tab, { loading: false, error: 'The page process stopped. Reload to try again.' }),
        );
        contents.on('before-input-event', (event, input) => {
            if (input.type !== 'keyDown') {
                return;
            }

            if ((input.control || input.meta) && input.key.toLowerCase() === 'l') {
                event.preventDefault();
                owner.focus();
                this.#send(tab, { type: 'focus-address', id });
            } else if (input.key === 'Escape') {
                this.#send(tab, { type: 'escape', id });
            }
        });

        return tab;
    }

    #load(tab: BrowserTab, url: string): void {
        this.#publish(tab, { url, loading: true, error: undefined, notice: undefined });
        const navigation = ++tab.navigation;
        void tab.contents.loadURL(url).catch((error: unknown) => {
            if (error instanceof Error && 'code' in error && error.code === 'ERR_ABORTED') {
                return;
            }

            if (!tab.contents.isDestroyed() && tab.navigation === navigation && tab.state.url === url) {
                this.#publish(tab, {
                    loading: false,
                    error: error instanceof Error ? error.message : 'Page loading failed.',
                });
            }
        });
    }

    #send(tab: BrowserTab, event: BrowserEvent): void {
        if (this.#tabs.get(tab.state.id) === tab && !tab.owner.isDestroyed()) {
            tab.owner.send('htp:browser-event', event);
        }
    }

    #publish(tab: BrowserTab, change: Partial<BrowserState>): void {
        if (this.#tabs.get(tab.state.id) !== tab || tab.contents.isDestroyed()) {
            return;
        }

        tab.state = {
            ...tab.state,
            ...change,
            revision: tab.state.revision + 1,
            canGoBack: tab.contents.navigationHistory.canGoBack(),
            canGoForward: tab.contents.navigationHistory.canGoForward(),
        };
        this.#send(tab, { type: 'state', state: tab.state });
    }

    #close(tab: BrowserTab): void {
        this.#tabs.delete(tab.state.id);

        if (!tab.window.isDestroyed()) {
            tab.window.contentView.removeChildView(tab.view);
        }

        const isolated = tab.partition;

        if (!tab.contents.isDestroyed()) {
            tab.contents.close({ waitForBeforeUnload: false });
        }

        // Each tab owns its handlers and partition. Do not retain closed-tab closures in a live Session.
        isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
        isolated.setPermissionCheckHandler(() => false);
        isolated.webRequest.onBeforeRequest(null);
        isolated.removeAllListeners('will-download');
        void isolated.clearStorageData().catch(() => console.warn('Could not clear closed browser storage.'));
    }
}
