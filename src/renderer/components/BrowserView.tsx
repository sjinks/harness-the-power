import { useCallback, useEffect, useRef, useState } from 'react';
import type { BrowserRequest, BrowserState } from '../../shared/browser';
import { errorMessage } from '../lib/format';
import { IconButton, Spinner } from './ui';

function hasVisibleOverlay(): boolean {
    const overlays = document.querySelectorAll(
        '[aria-modal="true"], dialog[open], .htp-menu--floating, .cyber-dropdown--open',
    );

    return [...overlays].some((element) => element.getClientRects().length > 0);
}

export function BrowserView({ id, active }: { readonly id: string; readonly active: boolean }): React.ReactNode {
    const [state, setState] = useState<BrowserState>({
        id,
        revision: -1,
        url: '',
        title: 'Browser',
        loading: false,
        canGoBack: false,
        canGoForward: false,
    });
    const [address, setAddress] = useState('');
    const [controlError, setControlError] = useState<string>();
    const [ready, setReady] = useState(false);
    const [expanded, setExpanded] = useState(false);
    const input = useRef<HTMLInputElement>(null);
    const surface = useRef<HTMLDivElement>(null);
    const revision = useRef(-1);
    const editing = useRef(false);
    const apply = useCallback(
        (next?: BrowserState): void => {
            if (next?.id !== id || next.revision < revision.current) {
                return;
            }

            revision.current = next.revision;
            setState(next);

            if (!editing.current) {
                setAddress(next.url);
            }
        },
        [id],
    );
    const request = async (payload: BrowserRequest): Promise<void> => {
        setControlError(undefined);

        try {
            apply(await window.htp?.browser(payload));
        } catch (error) {
            setControlError(errorMessage(error));
        }
    };

    useEffect(() => {
        const bridge = window.htp;

        if (!bridge) {
            return undefined;
        }

        let cancelled = false;
        revision.current = -1;
        const unsubscribe = bridge.onBrowser((event) => {
            if (event.type === 'state') {
                apply(event.state);
            } else if (event.id === id && event.type === 'focus-address') {
                input.current?.focus();
                input.current?.select();
            } else if (event.id === id && event.type === 'escape') {
                setExpanded(false);
            }
        });

        void bridge
            .browser({ id, type: 'open' })
            .then((initial) => {
                if (!cancelled) {
                    apply(initial);
                    setReady(true);
                }
            })
            .catch((error: unknown) => {
                if (!cancelled) {
                    setControlError(errorMessage(error));
                }
            });

        return () => {
            cancelled = true;
            unsubscribe();
            void bridge.browser({ id, type: 'close' }).catch(() => undefined);
        };
    }, [id, apply]);
    useEffect(() => {
        const bridge = window.htp;

        if (!bridge || !ready || !active) {
            return undefined;
        }

        let previous = '';
        const update = (): void => {
            const bounds = surface.current?.getBoundingClientRect();

            if (!bounds) {
                return;
            }

            // Native child views sit above DOM overlays: hide the surface while an application menu/modal is open.
            const visible = Boolean(state.url) && !state.error && !hasVisibleOverlay();
            const payload: BrowserRequest = {
                id,
                type: 'bounds',
                x: bounds.x,
                y: bounds.y,
                width: bounds.width,
                height: bounds.height,
                visible,
            };
            const signature = JSON.stringify(payload);

            if (signature !== previous) {
                previous = signature;
                void bridge.browser(payload).catch((error: unknown) => setControlError(errorMessage(error)));
            }
        };
        const observer = new MutationObserver(update);
        observer.observe(document.body, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ['class', 'open', 'aria-modal', 'hidden'],
        });
        let frame = requestAnimationFrame(function follow(): void {
            update();
            frame = requestAnimationFrame(follow);
        });

        update();

        return () => {
            cancelAnimationFrame(frame);
            observer.disconnect();
            void bridge
                .browser({ id, type: 'bounds', x: 0, y: 0, width: 0, height: 0, visible: false })
                .catch(() => undefined);
        };
    }, [id, ready, active, state.url, state.error]);
    useEffect(() => {
        if (!active) {
            return undefined;
        }

        const keyboard = (event: KeyboardEvent): void => {
            if (event.defaultPrevented || hasVisibleOverlay()) {
                return;
            }

            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'l') {
                event.preventDefault();
                input.current?.focus();
                input.current?.select();
            } else if (event.key === 'Escape') {
                setExpanded(false);
            }
        };

        window.addEventListener('keydown', keyboard);

        return () => window.removeEventListener('keydown', keyboard);
    }, [active]);
    const error = controlError ?? state.error;
    let surfaceMessage: string | undefined;

    if (!window.htp) {
        surfaceMessage = 'The integrated browser requires the desktop application.';
    } else if (!ready) {
        surfaceMessage = 'Opening browser…';
    } else if (!state.url) {
        surfaceMessage = 'Enter a website or local development-server address above. Ctrl/⌘+L focuses the address bar.';
    } else if (state.error) {
        surfaceMessage = 'Correct the address or reload to retry.';
    }

    return (
        <section className={`htp-browser ${expanded ? 'htp-browser--expanded' : ''}`} aria-label="Integrated browser">
            <form
                className="htp-browser__toolbar"
                onSubmit={(event) => {
                    event.preventDefault();
                    editing.current = false;
                    void request({ id, type: 'navigate', url: address });
                }}
            >
                <IconButton
                    icon="chevron-left"
                    label="Browser back"
                    disabled={!ready || !state.canGoBack}
                    onClick={() => {
                        void request({ id, type: 'back' });
                    }}
                />
                <IconButton
                    icon="chevron-right"
                    label="Browser forward"
                    disabled={!ready || !state.canGoForward}
                    onClick={() => {
                        void request({ id, type: 'forward' });
                    }}
                />
                <IconButton
                    icon={state.loading ? 'x' : 'refresh'}
                    label={state.loading ? 'Stop page loading' : 'Reload page'}
                    disabled={!ready || !state.url}
                    onClick={() => {
                        void request({ id, type: state.loading ? 'stop' : 'reload' });
                    }}
                />
                <input
                    ref={input}
                    type="text"
                    className="cyber-input htp-browser__address"
                    aria-label="Browser address"
                    placeholder="https://example.com or localhost:3000"
                    value={address}
                    disabled={!ready}
                    spellCheck={false}
                    onFocus={() => {
                        editing.current = true;
                    }}
                    onBlur={() => {
                        editing.current = false;
                    }}
                    onChange={(event) => {
                        editing.current = true;
                        setAddress(event.target.value);
                    }}
                />
                <button type="submit" className="cyber-btn cyber-btn--sm" disabled={!ready || !address.trim()}>
                    Go
                </button>
                <IconButton
                    icon={expanded ? 'minimize' : 'maximize'}
                    label={expanded ? 'Restore browser size' : 'Expand browser'}
                    onClick={() => setExpanded((current) => !current)}
                />
            </form>
            <div className="htp-browser__status" role="status" aria-live="polite">
                {state.loading ? (
                    <>
                        <Spinner /> Loading…
                    </>
                ) : (
                    state.title
                )}
            </div>
            {error && (
                <p className="htp-browser__error" role="alert">
                    {error}
                </p>
            )}
            {state.notice && (
                <p className="htp-browser__notice" role="status">
                    {state.notice}
                </p>
            )}
            <details className="htp-browser__policy">
                <summary>Browser privacy and restrictions</summary>
                <p>
                    Pages run without application APIs in a separate, temporary browser session. Cookies/logins are
                    retained only while this tab is open. Only HTTP/HTTPS navigation is supported. Popups, downloads,
                    device/location/clipboard/notification permissions and external application launches are blocked.
                    Sites may receive your IP address and any information you enter. Page-element capture is not
                    included.
                </p>
            </details>
            <div
                ref={surface}
                className="htp-browser__surface"
                aria-label="Web page surface"
                tabIndex={0}
                onFocus={() => {
                    if (ready && state.url) {
                        void request({ id, type: 'focus' });
                    }
                }}
            >
                {surfaceMessage && <p>{surfaceMessage}</p>}
            </div>
        </section>
    );
}
