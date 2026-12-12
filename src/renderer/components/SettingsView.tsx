import { useId, useState } from 'react';
import {
    DEFAULT_COMPACTION_CONTEXT_TOKENS,
    DEFAULT_COMPACTION_THRESHOLD_PERCENT,
    DEFAULT_CUSTOM_WORKING_CONTEXT_TOKENS,
    MAX_COMPACTION_CONTEXT_TOKENS,
    MIN_COMPACTION_CONTEXT_TOKENS,
} from '../../shared/compaction';
import { DEFAULT_SYSTEM_PROMPT } from '../../shared/default-system-prompt';
import { DEFAULT_EXECUTION_SETTINGS, EXECUTION_SETTING_RANGES } from '../../shared/execution-limits';
import {
    type AppSettings,
    DEFAULT_GIT_CO_AUTHOR,
    type ExternalFolderGrant,
    type PermissionPreset,
} from '../../shared/protocol';
import { loadTheme, saveTheme } from '../state/app';
import type { AppController } from '../state/controller';
import { useStore } from '../state/store';
import { ChatGptSettings } from './ChatGptSettings';
import { ProviderKeySettings } from './ProviderKeySettings';
import { TelegramSettingsForm } from './TelegramSettings';
import { ModelPicker, PermissionPicker } from './pickers';
import { Alert, Icon } from './ui';

const THEMES: { id: string; label: string }[] = [
    { id: 'cyan', label: 'Cyan' },
    { id: 'magenta', label: 'Magenta' },
    { id: 'acid', label: 'Acid' },
    { id: 'amber', label: 'Amber' },
];

const SETTINGS_TABS = [
    { id: 'agent', label: 'Agent' },
    { id: 'models', label: 'Models' },
    { id: 'telegram', label: 'Telegram' },
    { id: 'workspace', label: 'Workspace & data' },
    { id: 'interface', label: 'Interface' },
] as const;

function SettingsPanel({
    id,
    active,
    children,
}: {
    readonly id: string;
    readonly active: boolean;
    readonly children: React.ReactNode;
}): React.ReactNode {
    return (
        <div
            id={`${id}-panel`}
            className="htp-view__body"
            role="tabpanel"
            aria-labelledby={`${id}-tab`}
            hidden={!active}
            tabIndex={0}
        >
            {children}
        </div>
    );
}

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

function NumberSetting({
    label,
    value,
    min,
    max,
    onSave,
}: {
    readonly label: string;
    readonly value: number;
    readonly min: number;
    readonly max: number;
    readonly onSave: (value: number) => void;
}): React.ReactNode {
    return (
        <input
            key={value}
            className="cyber-input cyber-input--sm htp-settings__number"
            aria-label={label}
            type="number"
            min={min}
            max={max}
            required
            defaultValue={value}
            onBlur={(event) => {
                const input = event.currentTarget;
                if (!input.validity.valid) {
                    input.value = String(value);
                } else if (input.valueAsNumber !== value) {
                    onSave(input.valueAsNumber);
                }
            }}
            onKeyDown={(event) => {
                if (event.key === 'Enter') {
                    event.currentTarget.blur();
                }
            }}
        />
    );
}

const EXECUTION_FIELDS = [
    {
        key: 'executionMaxSteps',
        label: 'Model steps per execution',
        hint: 'Worker model calls allowed before pausing. Sending a new message resets this budget.',
    },
    {
        key: 'executionMaxTokens',
        label: 'Reported tokens per execution',
        hint: 'Input and output tokens summed across worker calls, including repeated and cached input. Sending a new message resets this budget; this is not a total cost cap.',
    },
    {
        key: 'executionStagnantSteps',
        label: 'Stagnation threshold',
        hint: 'Repeated evidence steps before the runtime pauses for your review.',
    },
    {
        key: 'goalMaxRuns',
        label: 'Goal evaluations per execution',
        hint: 'Completion checks allowed in each new execution pursuing an active goal.',
    },
] as const;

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

function ExternalFolders({ app }: { readonly app: AppController }): React.ReactNode {
    const state = useStore(app.store);
    const [selected, setSelected] = useState<string>();
    const [path, setPath] = useState('');
    const [access, setAccess] = useState<ExternalFolderGrant['access']>('read');
    const [saving, setSaving] = useState(false);
    const workspace =
        state.workspaces.find(({ path }) => path === (selected ?? state.draft.workspacePath)) ?? state.workspaces[0];
    const grants = state.settings?.externalFolderGrants ?? [];
    const save = async (next: ExternalFolderGrant[]): Promise<boolean> => {
        setSaving(true);
        try {
            app.set({ settings: await app.api.updateSettings({ externalFolderGrants: next }) });
            return true;
        } catch (error) {
            app.fail(error, 'Saving external folders');
            return false;
        } finally {
            setSaving(false);
        }
    };

    if (!workspace) {
        return <div className="htp-text-muted">Open a workspace to grant access to additional folders.</div>;
    }

    return (
        <div className="htp-external-folders">
            <p className="htp-text-muted">
                Grants apply to file tools in the selected workspace, including its Telegram sessions.
            </p>
            <label className="htp-row">
                Workspace
                <select
                    className="cyber-input cyber-input--sm"
                    value={workspace.path}
                    disabled={saving}
                    onChange={(event) => setSelected(event.currentTarget.value)}
                >
                    {state.workspaces.map((item) => (
                        <option key={item.path} value={item.path}>
                            {item.name}
                        </option>
                    ))}
                </select>
            </label>
            <form
                className="htp-row htp-row--wrap"
                onSubmit={(event) => {
                    event.preventDefault();
                    if (path.trim() && !saving) {
                        void save([...grants, { workspacePath: workspace.path, path, access }]).then((saved) => {
                            if (saved) {
                                setPath('');
                                setAccess('read');
                            }
                        });
                    }
                }}
            >
                <input
                    className="cyber-input cyber-input--sm"
                    aria-label="External folder path"
                    placeholder="Absolute path or ~/folder"
                    value={path}
                    disabled={saving}
                    onChange={(event) => setPath(event.currentTarget.value)}
                />
                <button
                    type="button"
                    className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                    disabled={saving || !window.htp}
                    onClick={() =>
                        void window.htp
                            ?.pickFolder('Choose an external folder')
                            .then((picked) => {
                                if (picked) {
                                    setPath(picked);
                                }
                            })
                            .catch((error: unknown) => app.fail(error, 'Choosing an external folder'))
                    }
                >
                    Browse
                </button>
                <select
                    className="cyber-input cyber-input--sm"
                    aria-label="Folder access"
                    value={access}
                    disabled={saving}
                    onChange={(event) => setAccess(event.currentTarget.value === 'write' ? 'write' : 'read')}
                >
                    <option value="read">Read-only</option>
                    <option value="write">Read/write</option>
                </select>
                <button type="submit" className="cyber-btn cyber-btn--sm" disabled={!path.trim() || saving}>
                    Add folder
                </button>
            </form>
            {grants
                .filter(({ workspacePath }) => workspacePath === workspace.path)
                .map((grant) => (
                    <div className="htp-row htp-row--wrap" key={grant.path}>
                        <code>{grant.path}</code>
                        <select
                            className="cyber-input cyber-input--sm"
                            aria-label={`Access to ${grant.path}`}
                            value={grant.access}
                            disabled={saving}
                            onChange={(event) => {
                                const access = event.currentTarget.value === 'write' ? 'write' : 'read';
                                void save(grants.map((item) => (item === grant ? { ...item, access } : item)));
                            }}
                        >
                            <option value="read">Read-only</option>
                            <option value="write">Read/write</option>
                        </select>
                        <button
                            type="button"
                            className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                            disabled={saving}
                            aria-label={`Remove access to ${grant.path}`}
                            onClick={() => void save(grants.filter((item) => item !== grant))}
                        >
                            Remove
                        </button>
                    </div>
                ))}
        </div>
    );
}

/** Application settings: defaults for new sessions, appearance and where the runtime keeps its data. */
function SystemPromptSetting({
    app,
    value,
}: {
    readonly app: AppController;
    readonly value: string | null;
}): React.ReactNode {
    const saved = value ?? DEFAULT_SYSTEM_PROMPT;
    const [draft, setDraft] = useState(saved);
    const [saving, setSaving] = useState(false);
    const hint = useId();
    const save = async (systemPrompt: string | null): Promise<void> => {
        setSaving(true);
        try {
            const settings = await app.api.updateSettings({ systemPrompt });
            setDraft(settings.systemPrompt ?? DEFAULT_SYSTEM_PROMPT);
            app.set({ settings });
        } catch (error) {
            app.fail(error, 'Saving the system prompt');
        } finally {
            setSaving(false);
        }
    };
    return (
        <form
            className="htp-system-prompt"
            onSubmit={(event) => {
                event.preventDefault();
                void save(draft.trim() && draft !== DEFAULT_SYSTEM_PROMPT ? draft : null);
            }}
        >
            <p id={hint} className="htp-text-muted">
                Replace the base prompt. The app still adds workspace instructions, agent instructions, and tool
                guidance.
            </p>
            <textarea
                className="cyber-textarea"
                aria-label="Base system prompt"
                aria-describedby={hint}
                rows={12}
                value={draft}
                disabled={saving}
                onChange={(event) => setDraft(event.currentTarget.value)}
            />
            <div className="htp-row htp-row--wrap">
                <button className="cyber-btn cyber-btn--sm" type="submit" disabled={saving || draft === saved}>
                    Save prompt
                </button>
                <button
                    className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                    type="button"
                    disabled={saving || (value === null && draft === DEFAULT_SYSTEM_PROMPT)}
                    onClick={() => {
                        if (value === null) {
                            setDraft(DEFAULT_SYSTEM_PROMPT);
                        } else {
                            void save(null);
                        }
                    }}
                >
                    Restore default
                </button>
            </div>
        </form>
    );
}

export function SettingsView({ app }: { readonly app: AppController }): React.ReactNode {
    const state = useStore(app.store);
    const [theme, setTheme] = useState(loadTheme());
    const [activeTab, setActiveTab] = useState<(typeof SETTINGS_TABS)[number]['id']>('agent');
    const tabsId = useId();
    const settings = state.settings;
    const coAuthor = settings?.gitCoAuthor ?? DEFAULT_GIT_CO_AUTHOR;
    const save = (patch: Partial<AppSettings>): void => {
        void app.api.updateSettings(patch).then(
            (next) => app.set({ settings: next }),
            (error: unknown) => app.fail(error, 'Saving settings'),
        );
    };
    const localWarning =
        state.runtime?.ollama.reachable &&
        state.models.some((model) => model.hasApiKey && model.id.startsWith('ollama/'));
    const availableProviders = new Map(
        state.models.filter((model) => model.hasApiKey).map((model) => [model.provider, model.apiKeyEnvVar] as const),
    );
    return (
        <div className="htp-view htp-settings">
            <header className="htp-view__header">
                <h2 className="htp-view__title">Settings</h2>
                <span className="htp-text-muted">Harness the Power {state.runtime?.version}</span>
            </header>
            <div
                className="cyber-tabs htp-sections htp-settings__tabs"
                role="tablist"
                aria-label="Settings sections"
                onKeyDown={(event) => {
                    const current = SETTINGS_TABS.findIndex((tab) => tab.id === activeTab);
                    const last = SETTINGS_TABS.length - 1;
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
                    setActiveTab(SETTINGS_TABS[next].id);
                    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
                }}
            >
                {SETTINGS_TABS.map(({ id, label }) => (
                    <button
                        key={id}
                        id={`${tabsId}-${id}-tab`}
                        type="button"
                        role="tab"
                        aria-selected={activeTab === id}
                        aria-controls={`${tabsId}-${id}-panel`}
                        tabIndex={activeTab === id ? 0 : -1}
                        className={`cyber-tab htp-section ${activeTab === id ? 'cyber-tab--active' : ''}`}
                        onClick={() => setActiveTab(id)}
                    >
                        {label}
                    </button>
                ))}
            </div>
            <SettingsPanel id={`${tabsId}-agent`} active={activeTab === 'agent'}>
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
                <Section title="System prompt">
                    {settings && (
                        <SystemPromptSetting
                            key={settings.systemPrompt ?? ''}
                            app={app}
                            value={settings.systemPrompt ?? null}
                        />
                    )}
                </Section>
                <Section title="Git">
                    <Row label="Commit co-author" hint="Enter Name <email>, or leave blank to omit the trailer.">
                        <input
                            key={coAuthor}
                            className="cyber-input cyber-input--sm"
                            aria-label="Commit co-author"
                            defaultValue={coAuthor}
                            disabled={!settings}
                            maxLength={256}
                            size={40}
                            type="text"
                            onBlur={(event) => {
                                const gitCoAuthor = event.currentTarget.value.trim();
                                event.currentTarget.value = gitCoAuthor;
                                if (gitCoAuthor !== coAuthor) {
                                    save({ gitCoAuthor });
                                }
                            }}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter') {
                                    event.currentTarget.blur();
                                }
                            }}
                        />
                    </Row>
                </Section>
                <Section title="Tools">
                    <Row
                        label="Code mode"
                        hint="The agent answers what needs several reads with one TypeScript program. The program can call the reading tools and nothing else, so it never waits for an approval."
                    >
                        <label className="cyber-switch">
                            <input
                                type="checkbox"
                                role="switch"
                                checked={settings?.codeMode === true}
                                onChange={(event) => save({ codeMode: event.currentTarget.checked })}
                            />
                            <span className="cyber-switch__track" />
                            <span className="cyber-switch__label">{settings?.codeMode ? 'On' : 'Off'}</span>
                        </label>
                    </Row>
                </Section>
                <Section title="Execution limits">
                    <p className="htp-text-muted">
                        Changes apply to new executions, not work already running. Paused goals still require an
                        explicit resume. Enter whole numbers within each field's range.
                    </p>
                    {EXECUTION_FIELDS.map(({ key, label, hint }) => (
                        <Row
                            key={key}
                            label={label}
                            hint={`${hint} 0 = disabled. Range: ${EXECUTION_SETTING_RANGES[key].min.toLocaleString()}–${EXECUTION_SETTING_RANGES[key].max.toLocaleString()}.`}
                        >
                            <NumberSetting
                                label={label}
                                value={settings?.[key] ?? DEFAULT_EXECUTION_SETTINGS[key]}
                                min={EXECUTION_SETTING_RANGES[key].min}
                                max={EXECUTION_SETTING_RANGES[key].max}
                                onSave={(value) => save({ [key]: value })}
                            />
                        </Row>
                    ))}
                </Section>
                <Section title="Context compaction">
                    <Row
                        label="Summarizing model"
                        hint="Summarizes older turns when the conversation fills its context budget."
                    >
                        <ModelPicker
                            models={state.models}
                            value={settings?.compactionModelId ?? undefined}
                            emptyLabel={settings?.compactionModelId ?? 'Use session model'}
                            onSelect={(compactionModelId) => save({ compactionModelId })}
                        />
                        {settings?.compactionModelId && (
                            <button
                                type="button"
                                className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                                onClick={() => save({ compactionModelId: null })}
                            >
                                Use session model
                            </button>
                        )}
                    </Row>
                    <Row
                        label="Fallback context window"
                        hint="Tokens to assume when models.dev has no limit for the selected model."
                    >
                        <NumberSetting
                            label="Fallback context window"
                            value={settings?.compactionContextTokens ?? DEFAULT_COMPACTION_CONTEXT_TOKENS}
                            min={MIN_COMPACTION_CONTEXT_TOKENS}
                            max={MAX_COMPACTION_CONTEXT_TOKENS}
                            onSave={(compactionContextTokens) => save({ compactionContextTokens })}
                        />
                    </Row>
                    <Row
                        label="Working context budget"
                        hint="Auto follows the session and summarizing models. Choose a custom budget to compact earlier and reduce repeated input costs."
                    >
                        <select
                            className="cyber-select cyber-select--sm"
                            aria-label="Working context mode"
                            value={typeof settings?.workingContextTokens === 'number' ? 'custom' : 'auto'}
                            onChange={(event) =>
                                save({
                                    workingContextTokens:
                                        event.currentTarget.value === 'custom'
                                            ? DEFAULT_CUSTOM_WORKING_CONTEXT_TOKENS
                                            : null,
                                })
                            }
                        >
                            <option value="auto">Auto (model-aware)</option>
                            <option value="custom">Custom budget</option>
                        </select>
                        {typeof settings?.workingContextTokens === 'number' && (
                            <NumberSetting
                                label="Working context budget"
                                value={settings.workingContextTokens}
                                min={MIN_COMPACTION_CONTEXT_TOKENS}
                                max={MAX_COMPACTION_CONTEXT_TOKENS}
                                onSave={(workingContextTokens) => save({ workingContextTokens })}
                            />
                        )}
                    </Row>
                    <Row
                        label="Compaction threshold"
                        hint="Percentage of the available conversation budget that triggers summarization."
                    >
                        <NumberSetting
                            label="Compaction threshold percentage"
                            value={settings?.compactionThresholdPercent ?? DEFAULT_COMPACTION_THRESHOLD_PERCENT}
                            min={1}
                            max={100}
                            onSave={(compactionThresholdPercent) => save({ compactionThresholdPercent })}
                        />
                        <span aria-hidden="true">%</span>
                    </Row>
                </Section>
            </SettingsPanel>
            <SettingsPanel id={`${tabsId}-models`} active={activeTab === 'models'}>
                <Section title="Model router classification">
                    <Row
                        label="Classifier model"
                        hint="Used on the first request when multiple routes are eligible. Only verified choice-capable decision models are listed; classification sends the current request to the selected provider and may add cost and latency."
                    >
                        <select
                            className="cyber-select cyber-select--sm"
                            aria-label="Classifier model"
                            disabled={!settings}
                            value={settings?.classifierModelId ?? ''}
                            onChange={(event) => save({ classifierModelId: event.currentTarget.value || null })}
                        >
                            <option value="">Not configured</option>
                            {settings?.classifierModelId &&
                                !state.classifierModels.some((model) => model.id === settings.classifierModelId) && (
                                    <option value={settings.classifierModelId} disabled>
                                        {settings.classifierModelId} (unavailable)
                                    </option>
                                )}
                            {state.classifierModels.map((model) => (
                                <option key={model.id} value={model.id} disabled={!model.configured}>
                                    {model.displayName} ({model.id}){model.configured ? '' : ' — API key required'}
                                </option>
                            ))}
                        </select>
                    </Row>
                </Section>
                <Section title="Providers">
                    <Row label="ChatGPT" hint="Use your ChatGPT plan for eligible AI requests.">
                        <ChatGptSettings app={app} />
                    </Row>
                    <Row
                        label="API keys"
                        hint="Saved keys use your system keyring. Environment variables and .env files work as a fallback."
                    >
                        <ProviderKeySettings
                            models={state.models}
                            classifierModels={state.classifierModels}
                            active={activeTab === 'models'}
                        />
                    </Row>
                    <Row label="Available providers">
                        {availableProviders.size > 0 ? (
                            [...availableProviders]
                                .sort(([left], [right]) => left.localeCompare(right))
                                .map(([id, variable]) => (
                                    <span
                                        key={id}
                                        className="cyber-badge cyber-badge--sm cyber-badge--green"
                                        title={variable ? `Environment variable: ${variable}` : undefined}
                                    >
                                        {id}
                                    </span>
                                ))
                        ) : (
                            <span className="cyber-badge cyber-badge--sm cyber-badge--magenta">
                                No providers available
                            </span>
                        )}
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
                                Connect a ChatGPT account, add a provider key to the environment, or install Ollama and
                                pull a model such as <code>qwen3</code>.
                            </Alert>
                        )}
                </Section>
            </SettingsPanel>
            <SettingsPanel id={`${tabsId}-telegram`} active={activeTab === 'telegram'}>
                {state.runtime && <TelegramSettingsForm app={app} workspaces={state.workspaces} />}
            </SettingsPanel>
            <SettingsPanel id={`${tabsId}-workspace`} active={activeTab === 'workspace'}>
                <Section title="External folders">
                    <ExternalFolders app={app} />
                </Section>
                <Section title="Data">
                    <Row
                        label="Conversation tracing"
                        hint="Save prompts, responses, and tool activity in the local database for new runs. Traces can contain private project data."
                    >
                        <label className="cyber-switch">
                            <input
                                type="checkbox"
                                role="switch"
                                aria-label="Conversation tracing"
                                checked={settings?.conversationTracing === true}
                                onChange={(event) => save({ conversationTracing: event.currentTarget.checked })}
                            />
                            <span className="cyber-switch__track" />
                            <span className="cyber-switch__label">{settings?.conversationTracing ? 'On' : 'Off'}</span>
                        </label>
                    </Row>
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
            </SettingsPanel>
            <SettingsPanel id={`${tabsId}-interface`} active={activeTab === 'interface'}>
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
            </SettingsPanel>
        </div>
    );
}
