import { Component, Suspense, lazy, useEffect, useRef, useState } from 'react';
import type { FileContent } from '../../shared/protocol';
import { errorMessage } from '../lib/format';
import { useLatest, useShortcut } from '../lib/hooks';
import type { EditorTab } from '../state/app';
import type { AppController } from '../state/controller';
import { useStore } from '../state/store';
import { DiffEditor, type EditorHandle, type LspQueryFn, MonacoEditor } from '../monaco/MonacoEditor';
import { languageForPath } from '../monaco/loader';
import { BrowserView } from './BrowserView';
import { AutomationsView } from './AutomationsView';
import { ChatView } from './ChatView';
import { CustomizationsView } from './CustomizationsView';
import { Markdown } from './Markdown';
import { MemoriesView } from './MemoriesView';
import { SettingsView } from './SettingsView';
import { Alert, Icon, IconButton } from './ui';

const TerminalView = lazy(() => import('./TerminalView'));

class TerminalErrorBoundary extends Component<{ readonly children: React.ReactNode }, { error?: string }> {
    public override state: { error?: string } = {};

    public static getDerivedStateFromError(error: unknown): { error: string } {
        return { error: errorMessage(error) };
    }

    public override render(): React.ReactNode {
        return this.state.error === undefined ? (
            this.props.children
        ) : (
            <div className="htp-terminal-error">
                <Alert tone="error" title="Could not open the terminal">
                    {this.state.error}
                </Alert>
                <button className="cyber-btn cyber-btn--sm" type="button" onClick={() => window.location.reload()}>
                    Reload window
                </button>
            </div>
        );
    }
}

const TAB_ICONS: Record<EditorTab['kind'], string> = {
    file: 'file-code',
    diff: 'git-pull',
    plan: 'file-text',
    customizations: 'sliders',
    automations: 'calendar',
    memories: 'file-text',
    settings: 'settings',
    terminal: 'terminal',
    browser: 'globe',
};

/** Edits one file: loads it from disk, tracks unsaved changes and saves with Ctrl+S. */
function FileEditor({ app, tab }: { readonly app: AppController; readonly tab: EditorTab }): React.ReactNode {
    const [file, setFile] = useState<FileContent | null>(null);
    const [error, setError] = useState<string>();
    const [content, setContent] = useState('');
    const [savedContent, setSavedContent] = useState<string | null>(null);
    const revision = useStore(app.store).fileRevision;
    const editor = useRef<EditorHandle>(null);
    const dirty = savedContent !== null && content !== savedContent;
    const path = tab.path!;
    const dirtyRef = useLatest(dirty);

    async function copyPath(): Promise<void> {
        try {
            await (window.htp ? window.htp.copyText(path) : navigator.clipboard.writeText(path));
            app.toast('success', 'Path copied', path);
        } catch (error) {
            app.fail(error, 'Copying the file path');
        }
    }

    useEffect(() => {
        let cancelled = false;
        void app.api
            .readFile(path)
            .then((loaded) => {
                // A change elsewhere, such as an edit by the agent, never replaces what the user typed and did not save.
                if (cancelled || dirtyRef.current) {
                    return;
                }

                setFile(loaded);
                setContent(loaded.content);
                setSavedContent(loaded.content);
                setError(undefined);
            })
            .catch((cause: unknown) => {
                if (!cancelled) {
                    setError(errorMessage(cause));
                    setFile(null);
                }
            });

        return (): void => {
            cancelled = true;
        };
        // Reload when the file changes elsewhere; unsaved edits are never overwritten automatically.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [path, revision]);

    useEffect(() => {
        if (!dirty) {
            return undefined;
        }

        const warn = (event: BeforeUnloadEvent): void => event.preventDefault();
        window.addEventListener('beforeunload', warn);

        return (): void => window.removeEventListener('beforeunload', warn);
    }, [dirty]);

    const save = async (): Promise<void> => {
        const text = editor.current?.getValue() ?? content;

        if (app.state.activeTabId !== tab.id || savedContent === null || text === savedContent) {
            return;
        }

        try {
            if (await app.saveFile(tab.id, text)) {
                setSavedContent(text);
            }
        } catch (cause) {
            app.fail(cause, 'Saving the file');
        }
    };

    useShortcut(
        (event) =>
            (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's',
        (event) => {
            // Only the visible file tab saves; other tabs keep their buffers.
            if (!event.defaultPrevented && !app.state.dialogs.length && app.state.activeTabId === tab.id) {
                event.preventDefault();
                event.stopPropagation();

                if (!event.repeat) {
                    void save();
                }
            }
        },
    );

    const lsp: LspQueryFn | undefined = tab.workspacePath
        ? (query) => app.api.lsp({ ...query, workspacePath: tab.workspacePath, path: tab.relativePath ?? query.path })
        : undefined;

    if (error) {
        return (
            <div className="htp-empty">
                <Icon name="error" size={28} className="cyber-text-magenta" />
                <p>Could not open the file.</p>
                <pre className="htp-pre">{error}</pre>
            </div>
        );
    }

    if (!file) {
        return <div className="htp-empty htp-text-muted">Loading…</div>;
    }

    if (file.encoding !== 'utf8') {
        return (
            <div className="htp-empty">
                <Icon name="file-image" size={28} />
                <p>This is a binary file ({file.size.toLocaleString()} bytes). The harness does not preview it yet.</p>
            </div>
        );
    }

    return (
        <div className="htp-file">
            <div className="htp-file__path" title={path}>
                {dirty && (
                    <button
                        type="button"
                        className="htp-file__dirty"
                        title="Save (Ctrl+S)"
                        onClick={() => {
                            void save();
                        }}
                    >
                        <Icon name="edit" size={13} /> Unsaved · save
                    </button>
                )}
                <span className="htp-truncate htp-file__path-text">{path}</span>
                <IconButton
                    icon="copy"
                    label="Copy full file path"
                    className="htp-file__copy-path"
                    onClick={() => {
                        void copyPath();
                    }}
                />
                {file.truncated && <span className="cyber-badge cyber-badge--sm cyber-badge--yellow">Truncated</span>}
            </div>
            <MonacoEditor
                ref={editor}
                value={content}
                path={path}
                position={tab.position}
                onChange={setContent}
                lsp={lsp}
                onOpenFile={(target, line) => {
                    void app.revealFile(target, line);
                }}
            />
        </div>
    );
}

function TabContent({
    app,
    tab,
    active,
}: {
    readonly app: AppController;
    readonly tab: EditorTab;
    readonly active: boolean;
}): React.ReactNode {
    if (tab.kind === 'browser') {
        return <BrowserView id={tab.id} active={active} />;
    }

    if (tab.kind === 'terminal') {
        return (
            <TerminalErrorBoundary>
                <Suspense fallback={<div className="htp-empty htp-text-muted">Opening terminal…</div>}>
                    <TerminalView app={app} cwd={tab.workspacePath} active={active} />
                </Suspense>
            </TerminalErrorBoundary>
        );
    }

    if (tab.kind === 'file') {
        return tab.path ? <FileEditor app={app} tab={tab} /> : null;
    }

    if (tab.kind === 'diff') {
        const diff = tab.diff ?? { original: '', modified: '', originalTitle: '', modifiedTitle: '' };

        return (
            <div className="htp-file">
                <div className="htp-file__path">
                    <span className="htp-truncate">
                        {diff.originalTitle || '(new file)'} → {diff.modifiedTitle}
                    </span>
                    {diff.original === diff.modified && (
                        <span className="cyber-badge cyber-badge--sm">No line changes</span>
                    )}
                </div>
                <DiffEditor
                    original={diff.original}
                    modified={diff.modified}
                    language={languageForPath(tab.path ?? '')}
                />
            </div>
        );
    }

    if (tab.kind === 'plan') {
        return (
            <div className="htp-file htp-file--document">
                <div className="htp-file__path">
                    <span className="htp-truncate">{tab.path}</span>
                </div>
                <div className="htp-document">
                    <Markdown text={tab.diff?.modified ?? ''} />
                </div>
            </div>
        );
    }

    if (tab.kind === 'customizations') {
        return <CustomizationsView app={app} />;
    }

    if (tab.kind === 'automations') {
        return <AutomationsView app={app} />;
    }

    if (tab.kind === 'memories') {
        return <MemoriesView app={app} />;
    }

    return <SettingsView app={app} />;
}

/** Editor tabs above the main area: the conversation always comes first, followed by open files and views. */
function TabBar({ app }: { readonly app: AppController }): React.ReactNode {
    const state = useStore(app.store);
    const session = state.sessions.find((candidate) => candidate.id === state.activeSessionId);

    return (
        <div className="htp-tabs" role="tablist" aria-label="Open editors">
            <button
                type="button"
                role="tab"
                aria-selected={state.activeTabId === undefined}
                className={`htp-tab ${state.activeTabId === undefined ? 'htp-tab--active' : ''}`}
                onClick={() => app.activateTab()}
            >
                <Icon name="message" size={14} />
                <span className="htp-truncate">{session ? session.title : 'New session'}</span>
            </button>
            {state.tabs.map((tab) => (
                <div
                    key={tab.id}
                    className={`htp-tab ${state.activeTabId === tab.id ? 'htp-tab--active' : ''}`}
                    role="tab"
                    aria-selected={state.activeTabId === tab.id}
                >
                    <button
                        type="button"
                        className="htp-tab__select"
                        title={tab.path ?? tab.title}
                        onClick={() => app.activateTab(tab.id)}
                        onAuxClick={(event) => {
                            if (event.button === 1) {
                                app.closeTab(tab.id);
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
                        onClick={() => app.closeTab(tab.id)}
                    >
                        <Icon name="x" size={13} />
                    </button>
                </div>
            ))}
            <span className="htp-grow" />
            {window.htp && (
                <IconButton
                    icon="globe"
                    label="New browser"
                    className="htp-tabs__action"
                    onClick={() => app.openBrowser()}
                />
            )}
            {window.htp && (
                <IconButton
                    icon="terminal"
                    label="New terminal"
                    className="htp-tabs__action"
                    onClick={() => app.openTerminal()}
                />
            )}
            {state.workspaces[0] && (
                <button
                    type="button"
                    className="htp-tab htp-tab--action"
                    title={state.workspaces[0].path}
                    onClick={() => {
                        void app.pickWorkspace();
                    }}
                >
                    <Icon name="folder-open" size={14} />
                    <span className="htp-truncate">{state.workspaces[0].name}</span>
                    {state.workspaces[0].branch && <span className="htp-text-muted">{state.workspaces[0].branch}</span>}
                </button>
            )}
        </div>
    );
}

/**
 * Main area: tab strip, then the selected pane. Every open pane stays mounted and is only hidden, so an unsaved edit,
 * a scroll position or a running conversation survives switching between tabs.
 */
export function EditorArea({ app }: { readonly app: AppController }): React.ReactNode {
    const state = useStore(app.store);
    useShortcut(
        (event) =>
            event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            !event.shiftKey &&
            (event.key === '`' || event.code === 'Backquote'),
        (event) => {
            if (event.defaultPrevented || !window.htp || app.state.dialogs.length > 0) {
                return;
            }

            event.preventDefault();
            event.stopPropagation();

            if (!event.repeat) {
                app.toggleTerminal();
            }
        },
    );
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
            app.activateTab(tabIds[next]);
        },
    );

    return (
        <main className="htp-main">
            <TabBar app={app} />
            <div className="htp-main__content">
                <div className="htp-main__pane" hidden={state.activeTabId !== undefined}>
                    <ChatView app={app} />
                </div>
                {state.tabs.map((tab) => (
                    <div key={tab.id} className="htp-main__pane" hidden={tab.id !== state.activeTabId}>
                        <TabContent app={app} tab={tab} active={tab.id === state.activeTabId} />
                    </div>
                ))}
            </div>
        </main>
    );
}
