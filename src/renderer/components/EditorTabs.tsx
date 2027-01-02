import { useEffect, useRef } from 'react';
import { useShortcut } from '../lib/hooks';
import type { EditorTab } from '../state/app';
import type { AppController } from '../state/controller';
import { useStore } from '../state/store';
import { Icon, IconButton } from './ui';

const TAB_ICONS: Record<EditorTab['kind'], string> = {
    file: 'file-code',
    diff: 'git-pull',
    plan: 'file-text',
    customizations: 'sliders',
    automations: 'calendar',
    workflows: 'file-text',
    memories: 'file-text',
    settings: 'settings',
    terminal: 'terminal',
    browser: 'globe',
};

function tabButtons(strip: HTMLDivElement): HTMLButtonElement[] {
    return Array.from(strip.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
}

function revealTab(strip: HTMLDivElement, target: Element | null): void {
    const tab = target?.closest('.htp-tab');

    if (!tab) {
        return;
    }

    const bounds = strip.getBoundingClientRect();
    const rect = tab.getBoundingClientRect();

    // Scroll only the editor strip, never the editor pane or the surrounding window.
    if (rect.left < bounds.left) {
        strip.scrollLeft += rect.left - bounds.left;
    } else if (rect.right > bounds.right) {
        strip.scrollLeft += rect.right - bounds.right;
    }
}

/** The scrollable conversation and editor tabs, with independent workspace/browser/terminal actions. */
export function EditorTabs({ app, tabsId }: { readonly app: AppController; readonly tabsId: string }): React.ReactNode {
    const state = useStore(app.store);
    const session = state.sessions.find((candidate) => candidate.id === state.activeSessionId);
    const workspace = state.workspaces.at(0);
    const strip = useRef<HTMLDivElement>(null);
    const focusAfterClose = useRef<{ id?: string } | undefined>(undefined);

    useEffect(() => {
        const list = strip.current;

        if (!list) {
            return;
        }

        const active = list.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
        const restore = focusAfterClose.current;
        focusAfterClose.current = undefined;

        if (restore && document.activeElement === document.body) {
            const index = restore.id === undefined ? 0 : state.tabs.findIndex(({ id }) => id === restore.id) + 1;
            const next = index > 0 || restore.id === undefined ? (tabButtons(list).at(index) ?? active) : active;

            next?.focus({ preventScroll: true });
            revealTab(list, next);

            return;
        }

        revealTab(list, active);
    }, [state.activeTabId, state.tabs, session?.title]);

    useEffect(() => {
        const list = strip.current;

        if (!list) {
            return undefined;
        }

        const observer = new ResizeObserver(() => {
            const focus = document.activeElement;
            const target = list.contains(focus) ? focus : list.querySelector('[role="tab"][aria-selected="true"]');
            revealTab(list, target);
        });

        observer.observe(list);

        return () => observer.disconnect();
    }, []);

    useShortcut(
        (event) =>
            event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            !event.shiftKey &&
            (event.key === 'PageUp' || event.key === 'PageDown'),
        (event) => {
            const { tabs, activeTabId, dialogs } = app.state;

            if (event.defaultPrevented || dialogs.length || tabs.length === 0) {
                return;
            }

            event.preventDefault();
            event.stopPropagation();
            const tabIds = [undefined, ...tabs.map((tab) => tab.id)];
            const current = tabIds.indexOf(activeTabId);
            const direction = event.key === 'PageUp' ? -1 : 1;
            const next = (current + direction + tabIds.length) % tabIds.length;
            // Keep keyboard focus in the tab strip only if the shortcut originated there.
            const list = strip.current;
            const preserveEditorTabFocus = list?.contains(document.activeElement) ?? false;
            app.activateTab(tabIds[next], { preserveEditorTabFocus });

            if (preserveEditorTabFocus && list) {
                tabButtons(list).at(next)?.focus();
            }
        },
    );

    function closeTab(id: string, trigger: HTMLButtonElement): void {
        const index = state.tabs.findIndex((tab) => tab.id === id);

        if (index >= 0 && document.activeElement === trigger) {
            const neighbor = state.tabs.at(index + 1) ?? (index > 0 ? state.tabs.at(index - 1) : undefined);
            focusAfterClose.current = { id: neighbor?.id };
        }

        app.closeTab(id, { preserveEditorTabFocus: document.activeElement === trigger });
    }

    return (
        <div className="htp-tabs">
            <div
                ref={strip}
                className="htp-tabs__editors"
                role="tablist"
                aria-label="Open editors"
                onFocusCapture={(event) => revealTab(event.currentTarget, event.target)}
                onKeyDown={(event) => {
                    const target = event.target;

                    if (
                        !(target instanceof HTMLButtonElement) ||
                        target.getAttribute('role') !== 'tab' ||
                        event.altKey ||
                        event.ctrlKey ||
                        event.metaKey ||
                        event.shiftKey
                    ) {
                        return;
                    }

                    const buttons = tabButtons(event.currentTarget);
                    const current = buttons.indexOf(target);
                    const last = buttons.length - 1;
                    let next: number;

                    switch (event.key) {
                        case 'ArrowLeft':
                            next = current === 0 ? last : current - 1;
                            break;
                        case 'ArrowRight':
                            next = current === last ? 0 : current + 1;
                            break;
                        case 'Home':
                            next = 0;
                            break;
                        case 'End':
                            next = last;
                            break;
                        default:
                            return;
                    }

                    event.preventDefault();
                    app.activateTab(next === 0 ? undefined : state.tabs.at(next - 1)?.id, {
                        preserveEditorTabFocus: true,
                    });
                    buttons[next]?.focus();
                }}
            >
                <button
                    id={`${tabsId}-tab-0`}
                    type="button"
                    role="tab"
                    aria-controls={`${tabsId}-panel-0`}
                    aria-selected={state.activeTabId === undefined}
                    className={`htp-tab ${state.activeTabId === undefined ? 'htp-tab--active' : ''}`}
                    title={session?.title ?? 'New session'}
                    onClick={() => app.activateTab()}
                >
                    <Icon name="message" size={14} />
                    <span className="htp-truncate">{session ? session.title : 'New session'}</span>
                </button>
                {state.tabs.map((tab, index) => (
                    <div
                        key={tab.id}
                        className={`htp-tab ${state.activeTabId === tab.id ? 'htp-tab--active' : ''}`}
                        role="presentation"
                    >
                        <button
                            id={`${tabsId}-tab-${index + 1}`}
                            type="button"
                            role="tab"
                            aria-controls={`${tabsId}-panel-${index + 1}`}
                            aria-selected={state.activeTabId === tab.id}
                            className="htp-tab__select"
                            title={tab.path ?? tab.title}
                            onClick={() => app.activateTab(tab.id)}
                            onAuxClick={(event) => {
                                if (event.button === 1) {
                                    closeTab(tab.id, event.currentTarget);
                                }
                            }}
                        >
                            <Icon name={TAB_ICONS[tab.kind]} size={14} />
                            <span className="htp-truncate">{tab.title}</span>
                        </button>
                        <button
                            type="button"
                            className="htp-tab__close"
                            aria-label={`Close ${tab.title}`}
                            onClick={(event) => closeTab(tab.id, event.currentTarget)}
                        >
                            <Icon name="x" size={13} />
                        </button>
                    </div>
                ))}
            </div>
            {(window.htp ?? workspace) && (
                <div className="htp-tabs__actions" role="group" aria-label="Editor actions">
                    {window.htp && (
                        <>
                            <IconButton
                                icon="globe"
                                label="New browser"
                                className="htp-tabs__action"
                                onClick={() => app.openBrowser()}
                            />
                            <IconButton
                                icon="terminal"
                                label="New terminal"
                                className="htp-tabs__action"
                                onClick={() => app.openTerminal()}
                            />
                        </>
                    )}
                    {workspace && (
                        <button
                            type="button"
                            className="htp-tab htp-tab--action"
                            title={workspace.path}
                            onClick={() => {
                                void app.pickWorkspace();
                            }}
                        >
                            <Icon name="folder-open" size={14} />
                            <span className="htp-truncate">{workspace.name}</span>
                            {workspace.branch && (
                                <span className="htp-text-muted htp-truncate" title={workspace.branch}>
                                    {workspace.branch}
                                </span>
                            )}
                        </button>
                    )}
                </div>
            )}
        </div>
    );
}
