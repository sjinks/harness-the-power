import { useEffect, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { DEFAULT_TERMINAL_SETTINGS } from '../../shared/terminal-settings';
import { useLatest } from '../lib/hooks';
import type { AppController } from '../state/controller';
import { useStore } from '../state/store';
import '@xterm/xterm/css/xterm.css';
import { errorMessage } from '../lib/format';
import { Alert } from './ui';

export default function TerminalView({
    app,
    cwd,
    active,
}: {
    readonly app: AppController;
    readonly cwd?: string;
    readonly active: boolean;
}): React.ReactNode {
    const state = useStore(app.store);
    const preferences = useLatest({ ...DEFAULT_TERMINAL_SETTINGS, ...state.settings });
    const host = useRef<HTMLDivElement>(null);
    const currentTerminal = useRef<Terminal>(null);
    const [error, setError] = useState<string>();

    useEffect(() => {
        const desktop = window.htp;
        const element = host.current;

        if (!desktop || !element) {
            return undefined;
        }

        // Each mount owns a fresh PTY, including a remount after React's development cleanup.
        const id = crypto.randomUUID();
        const terminalTheme = (): NonNullable<Terminal['options']['theme']> => {
            const style = getComputedStyle(element);

            return {
                background: style.backgroundColor,
                foreground: style.color,
                cursor: style.getPropertyValue('--htp-accent-300').trim(),
            };
        };
        const settings = preferences.current;
        const terminal = new Terminal({
            ignoreBracketedPasteMode: settings.terminalIgnoreBracketedPasteMode,
            fontFamily: 'JetBrains Mono, ui-monospace, monospace',
            fontSize: 13,
            cursorBlink: true,
            disableStdin: true,
            scrollback: 4000,
            theme: terminalTheme(),
        });
        const fit = new FitAddon();

        try {
            terminal.loadAddon(fit);
            terminal.open(element);
        } catch (error) {
            terminal.dispose();

            throw error;
        }

        currentTerminal.current = terminal;

        let disposed = false;
        let exited = false;
        let ready = false;
        const fail = (cause: unknown): void => {
            if (!disposed && !exited) {
                setError(errorMessage(cause));
            }
        };
        const resize = (): void => {
            // An inactive tab is still mounted, but has no layout to measure.
            if (element.clientWidth > 0 && element.clientHeight > 0) {
                try {
                    fit.fit();
                } catch (error) {
                    fail(error);
                }
            }
        };
        const input = terminal.onData((data) => {
            if (ready) {
                void desktop.terminal({ type: 'input', id, data }).catch(fail);
            }
        });
        const selection = terminal.onSelectionChange(() => {
            const text = terminal.getSelection();

            if (preferences.current.terminalCopyOnSelection && text) {
                void desktop.copyText(text).catch(fail);
            }
        });
        const dimensions = terminal.onResize(({ cols, rows }) => {
            if (ready) {
                void desktop.terminal({ type: 'resize', id, cols, rows }).catch(fail);
            }
        });
        const unsubscribe = desktop.onTerminal((event) => {
            if (event.id !== id) {
                return;
            }

            if (event.type === 'data') {
                terminal.write(event.data);
            } else {
                exited = true;
                ready = false;
                terminal.options.disableStdin = true;
                terminal.writeln(`\r\n[Shell exited with code ${event.exitCode}]`);
            }
        });
        const observer = new ResizeObserver(resize);
        observer.observe(element);
        const themeObserver = new MutationObserver(() => {
            terminal.options.theme = terminalTheme();
        });

        themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
        resize();
        const { cols, rows } = terminal;
        void desktop
            .terminal({
                type: 'start',
                id,
                cwd,
                cols,
                rows,
                shell: settings.terminalDefaultShell,
                inheritEnvironment: settings.terminalInheritEnvironment,
            })
            .then(() => {
                if (!disposed && !exited) {
                    ready = true;
                    terminal.options.disableStdin = false;

                    if (terminal.cols !== cols || terminal.rows !== rows) {
                        return desktop.terminal({ type: 'resize', id, cols: terminal.cols, rows: terminal.rows });
                    }
                }

                return undefined;
            })
            .catch(fail);

        return (): void => {
            disposed = true;
            observer.disconnect();
            themeObserver.disconnect();
            unsubscribe();
            input.dispose();
            dimensions.dispose();
            selection.dispose();
            terminal.dispose();
            currentTerminal.current = null;
            void desktop.terminal({ type: 'close', id }).catch(() => undefined);
        };
    }, [cwd, preferences]);

    useEffect(() => {
        if (active && !state.preserveEditorTabFocus) {
            currentTerminal.current?.focus();
        }
    }, [active, state.preserveEditorTabFocus]);

    return (
        <div className="htp-terminal" aria-label="Terminal">
            {error && (
                <Alert tone="error" title="Terminal error">
                    {error}
                </Alert>
            )}
            <div className="htp-terminal__screen" ref={host} />
        </div>
    );
}
