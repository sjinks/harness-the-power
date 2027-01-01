import { useState } from 'react';
import type { AppSettings } from '../../../shared/protocol';
import { loadTheme, saveTheme } from '../../state/app';
import { Row, Section } from './SettingsLayout';
import type { SaveSettings } from './settingsPersistence';

const THEMES: { id: string; label: string }[] = [
    { id: 'cyan', label: 'Cyan' },
    { id: 'magenta', label: 'Magenta' },
    { id: 'acid', label: 'Acid' },
    { id: 'amber', label: 'Amber' },
];

const SHORTCUTS: [string, string][] = [
    ['Ctrl+N', 'New session'],
    ['Ctrl+O', 'Open a workspace folder'],
    ['Ctrl+,', 'Settings'],
    ['Ctrl+B / Ctrl+Alt+B', 'Toggle the primary / secondary sidebar'],
    ['Ctrl+S', 'Save the open file'],
    ['Alt+Z', 'Toggle editor word wrap'],
    ['Enter / Shift+Enter', 'Send / insert a new line'],
    ['Ctrl/⌘+Enter', 'Steer the running agent'],
    ['Esc', 'Stop the running agent'],
    ['/', 'Skills and agent commands in the prompt box'],
];

export function InterfaceSettings({
    settings,
    save,
}: {
    readonly settings: AppSettings | null;
    readonly save: SaveSettings;
}): React.ReactNode {
    const [theme, setTheme] = useState(loadTheme());

    return (
        <>
            <Section title="Appearance">
                <Row label="Theme">
                    <div className="cyber-tabs cyber-tabs--pills htp-pills" role="tablist">
                        {THEMES.map((option) => (
                            <button
                                key={option.id}
                                type="button"
                                role="tab"
                                aria-selected={theme === option.id}
                                className={`cyber-tab cyber-tab--sm htp-pill ${theme === option.id ? 'htp-pill--active' : ''}`}
                                onClick={() => {
                                    setTheme(option.id);
                                    saveTheme(option.id);
                                }}
                            >
                                {option.label}
                            </button>
                        ))}
                    </div>
                </Row>
            </Section>
            <Section title="Terminal">
                <p className="htp-text-muted">Changes apply to newly opened terminals.</p>
                <Row
                    label="Default shell"
                    hint="Shell executable only, without arguments. Leave empty for the platform default."
                >
                    <input
                        className="cyber-input"
                        aria-label="Default shell"
                        defaultValue={settings?.terminalDefaultShell ?? ''}
                        onBlur={(event) => save({ terminalDefaultShell: event.currentTarget.value })}
                    />
                </Row>
                <Row
                    label="Inherit environment"
                    hint="Pass the application environment to the shell. When disabled, only terminal metadata and Windows SystemRoot are supplied; shell startup files may add variables."
                >
                    <input
                        type="checkbox"
                        aria-label="Inherit environment"
                        checked={settings?.terminalInheritEnvironment ?? true}
                        onChange={(event) => save({ terminalInheritEnvironment: event.currentTarget.checked })}
                    />
                </Row>
                <Row
                    label="Ignore bracketed paste mode"
                    hint="Paste without bracketed-paste markers, even when the shell requests them."
                >
                    <input
                        type="checkbox"
                        aria-label="Ignore bracketed paste mode"
                        checked={settings?.terminalIgnoreBracketedPasteMode ?? false}
                        onChange={(event) => save({ terminalIgnoreBracketedPasteMode: event.currentTarget.checked })}
                    />
                </Row>
                <Row label="Copy on selection">
                    <input
                        type="checkbox"
                        aria-label="Copy on selection"
                        checked={settings?.terminalCopyOnSelection ?? false}
                        onChange={(event) => save({ terminalCopyOnSelection: event.currentTarget.checked })}
                    />
                </Row>
            </Section>
            <Section title="Keyboard shortcuts">
                <dl className="htp-settings__shortcuts">
                    {SHORTCUTS.map(([keys, action]) => (
                        <div key={keys} className="htp-settings__shortcut">
                            <dt>
                                <kbd className="htp-kbd">{keys}</kbd>
                            </dt>
                            <dd>{action}</dd>
                        </div>
                    ))}
                </dl>
            </Section>
        </>
    );
}
