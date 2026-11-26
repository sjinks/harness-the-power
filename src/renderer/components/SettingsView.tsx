import { useState } from 'react';
import type { AppSettings, PermissionPreset } from '../../shared/protocol';
import { loadTheme, saveTheme } from '../state/app';
import type { AppController } from '../state/controller';
import { useStore } from '../state/store';
import { ModelPicker, PermissionPicker } from './pickers';
import { Alert, Icon } from './ui';

const THEMES: { id: string; label: string }[] = [
    { id: 'cyan', label: 'Cyan' },
    { id: 'magenta', label: 'Magenta' },
    { id: 'acid', label: 'Acid' },
    { id: 'amber', label: 'Amber' },
];

function Section({ title, children }: { readonly title: string; readonly children: React.ReactNode }): React.ReactNode {
    return (
        <section className="htp-settings__section">
            <h3 className="htp-settings__title">{title}</h3>
            {children}
        </section>
    );
}

function Row({
    label,
    children,
    hint,
}: {
    readonly label: string;
    readonly children: React.ReactNode;
    readonly hint?: string;
}): React.ReactNode {
    return (
        <div className="htp-settings__row">
            <div className="htp-settings__label">
                <div>{label}</div>
                {hint && <div className="htp-text-muted">{hint}</div>}
            </div>
            <div className="htp-settings__control">{children}</div>
        </div>
    );
}

const SHORTCUTS: [string, string][] = [
    ['Ctrl+N', 'New session'],
    ['Ctrl+O', 'Open a workspace folder'],
    ['Ctrl+,', 'Settings'],
    ['Ctrl+B / Ctrl+Alt+B', 'Toggle the primary / secondary sidebar'],
    ['Ctrl+S', 'Save the open file'],
    ['Enter / Shift+Enter', 'Send / insert a new line'],
    ['Esc', 'Stop the running agent'],
    ['/', 'Skills and agent commands in the prompt box'],
];

/** Application settings: defaults for new sessions, appearance and where the runtime keeps its data. */
export function SettingsView({ app }: { readonly app: AppController }): React.ReactNode {
    const state = useStore(app.store);
    const [theme, setTheme] = useState(loadTheme());
    const settings = state.settings;
    const save = (patch: Partial<AppSettings>): void => {
        void app.api.updateSettings(patch).then(
            (next) => app.set({ settings: next }),
            (error: unknown) => app.fail(error, 'Saving settings'),
        );
    };
    const localWarning =
        state.runtime?.ollama.reachable &&
        state.models.some((model) => model.hasApiKey && model.id.startsWith('ollama/'));
    return (
        <div className="htp-view htp-settings">
            <header className="htp-view__header">
                <h2 className="htp-view__title">Settings</h2>
                <span className="htp-text-muted">Harness the Power {state.runtime?.version}</span>
            </header>
            <div className="htp-view__body">
                <Section title="New sessions">
                    <Row
                        label="Permissions"
                        hint="The level a new session starts with. Change it per session in the prompt box."
                    >
                        <PermissionPicker
                            value={settings?.permissionPreset ?? 'manual'}
                            onSelect={(preset: PermissionPreset) => save({ permissionPreset: preset })}
                        />
                    </Row>
                    <Row
                        label="Default model"
                        hint="Used when a session does not name a model. Empty means the most recently used model."
                    >
                        <ModelPicker
                            models={state.models}
                            value={settings?.defaultModelId}
                            defaultModelId={settings?.defaultModelId}
                            onSelect={(modelId: string) => save({ defaultModelId: modelId })}
                        />
                    </Row>
                </Section>
                <Section title="Models">
                    <Row label="Credentials" hint="Provider keys come from the environment and from .env files.">
                        <div className="htp-settings__providers">
                            {state.runtime?.providers.length ? (
                                state.runtime.providers.map((provider) => (
                                    <span
                                        key={provider.id}
                                        className="cyber-badge cyber-badge--sm cyber-badge--green"
                                        title={
                                            provider.apiKeyEnvVar ? `Set as ${provider.apiKeyEnvVar}` : 'Needs no key'
                                        }
                                    >
                                        {provider.id}
                                    </span>
                                ))
                            ) : (
                                <span className="cyber-badge cyber-badge--sm cyber-badge--magenta">
                                    No provider keys found
                                </span>
                            )}
                        </div>
                    </Row>
                    <Row
                        label="Local models"
                        hint={state.runtime ? `Ollama at ${state.runtime.ollama.url}` : undefined}
                    >
                        <span
                            className={`cyber-badge cyber-badge--sm ${state.runtime?.ollama.reachable ? 'cyber-badge--green' : 'cyber-badge--chrome'}`}
                        >
                            {state.runtime?.ollama.reachable ? 'Running' : 'Not running'}
                        </span>
                    </Row>
                    {localWarning && (
                        <Alert tone="warning" title="Check the Ollama context length">
                            Agent prompts with tools need room. Start Ollama with{' '}
                            <code>OLLAMA_CONTEXT_LENGTH=32768</code> (the default is 4096) so instructions and tools are
                            not cut off.
                        </Alert>
                    )}
                    {!localWarning &&
                        state.runtime &&
                        !state.runtime.ollama.reachable &&
                        state.models.every((model) => !model.hasApiKey) && (
                            <Alert tone="warning" title="No model is available">
                                Add a provider key to the environment, or install Ollama and pull a model such as{' '}
                                <code>qwen3</code>.
                            </Alert>
                        )}
                </Section>
                <Section title="Appearance">
                    <Row label="Theme" hint="Cybercore accent colors.">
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
                <Section title="Data">
                    <Row label="Runtime data" hint="Conversations, settings and logs live here.">
                        <button
                            type="button"
                            className="htp-link"
                            title="Open the data folder"
                            onClick={() =>
                                void window.htp?.showItemInFolder(`${state.runtime?.dataDir ?? ''}/logs/runtime.log`)
                            }
                        >
                            <Icon name="folder-open" size={14} />
                            {state.runtime?.dataDir}
                        </button>
                    </Row>
                    <Row
                        label="Copilot configuration"
                        hint="Personal instructions, skills, agents, MCP and language servers are read from here."
                    >
                        <span className="htp-font-mono">{state.runtime?.copilotHome}</span>
                    </Row>
                    <Row label="Recent workspaces" hint={`${state.runtime?.recentWorkspaces.length ?? 0} folders`}>
                        <button
                            type="button"
                            className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                            onClick={() => save({ recentWorkspaces: [] })}
                        >
                            Clear list
                        </button>
                    </Row>
                </Section>
            </div>
        </div>
    );
}
