import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
    CODEX_CONTEXT_PERCENT,
    DEFAULT_CODEX_KEEP_USER_TOKENS,
    DEFAULT_COMPACTION_CONTEXT_TOKENS,
    DEFAULT_COMPACTION_THRESHOLD_PERCENT,
    DEFAULT_CUSTOM_WORKING_CONTEXT_TOKENS,
    DEFAULT_OBSERVATION_MESSAGE_TOKENS,
    DEFAULT_PI_KEEP_RECENT_TOKENS,
    DEFAULT_PI_RESERVE_TOKENS,
    DEFAULT_REFLECTION_OBSERVATION_TOKENS,
    MAX_COMPACTION_CONTEXT_TOKENS,
    MIN_COMPACTION_CONTEXT_TOKENS,
} from '../../shared/compaction';
import { DEFAULT_SYSTEM_PROMPT } from '../../runtime/prompts/default-system-prompt';
import { DEFAULT_PROMPT_SECTION_TEXT, DYNAMIC_PROMPT_SECTION_CONTENT } from '../../runtime/prompts/agent-prompt';
import { DEFAULT_EXECUTION_SETTINGS, EXECUTION_SETTING_RANGES } from '../../shared/execution-limits';
import {
    type AppSettings,
    DEFAULT_GIT_CO_AUTHOR,
    DEFAULT_TRACE_RETENTION_DAYS,
    type ExternalFolderGrant,
    MAX_TRACE_RETENTION_DAYS,
    type PermissionPreset,
} from '../../shared/protocol';
import {
    type PersonalityInfo,
    SYSTEM_PROMPT_SECTIONS,
    type SystemPromptSection,
    type SystemPromptSectionText,
    TOOL_GUIDANCE_SECTIONS,
} from '../../shared/system-prompt';
import { loadTheme, saveTheme } from '../state/app';
import type { AppController } from '../state/controller';
import { useStore } from '../state/store';
import { MergerySettings } from './MergerySettings';
import { A2aSettings } from './A2aSettings';
import { ChatGptSettings } from './ChatGptSettings';
import { DockerSandboxSettings } from './DockerSandboxSettings';
import { ModelCapabilitiesSettings } from './ModelCapabilitiesSettings';
import { ProviderKeySettings } from './ProviderKeySettings';
import { TelegramSettingsForm } from './TelegramSettings';
import { ModelPicker, PermissionPicker } from './pickers';
import { Alert, Icon } from './ui';

function strategyDescription(strategy: AppSettings['compactionStrategy']): string {
    if (strategy === 'pi') {
        return 'Pi summarizes older conversation turns while keeping a recent raw tail.';
    }
    if (strategy === 'codex') {
        return 'Codex compaction summarizes the conversation and keeps recent user requests available.';
    }
    return 'Observational Memory records observations and can reflect them into a shorter summary.';
}

function observeOption(value: AppSettings['compactionObserveAttachments']): string {
    if (value === true) {
        return 'true';
    }
    if (value === false) {
        return 'false';
    }
    return value ?? 'sdk-default';
}

function parseObserveOption(value: string): NonNullable<AppSettings['compactionObserveAttachments']> {
    if (value === 'true') {
        return true;
    }
    if (value === 'false') {
        return false;
    }
    return value === 'auto' ? 'auto' : 'sdk-default';
}

const THEMES: { id: string; label: string }[] = [
    { id: 'cyan', label: 'Cyan' },
    { id: 'magenta', label: 'Magenta' },
    { id: 'acid', label: 'Acid' },
    { id: 'amber', label: 'Amber' },
];

const SETTINGS_TABS = [
    { id: 'agent', label: 'Agent' },
    { id: 'system-prompt', label: 'System Prompt' },
    { id: 'compaction', label: 'Compaction' },
    { id: 'models', label: 'Models' },
    { id: 'telegram', label: 'Telegram' },
    { id: 'a2a', label: 'A2A' },
    { id: 'mergery', label: 'Mergery' },
    { id: 'workspace', label: 'Workspace & data' },
    { id: 'sandboxes', label: 'Sandboxes' },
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

type UpdateSettings = (patch: Partial<AppSettings>, expectedTemporaryDirectory?: string) => Promise<AppSettings>;

const tempDirectoryRequests = new WeakMap<AppController, { revision: number; writes: number; reading: number }>();

function tempRequestsFor(app: AppController) {
    const requests = tempDirectoryRequests.get(app) ?? { revision: 0, writes: 0, reading: 0 };
    tempDirectoryRequests.set(app, requests);
    return requests;
}

function ExternalFolders({
    app,
    updateSettings,
}: {
    readonly app: AppController;
    readonly updateSettings: UpdateSettings;
}): React.ReactNode {
    const state = useStore(app.store);
    const [selected, setSelected] = useState<string>();
    const [path, setPath] = useState('');
    const [access, setAccess] = useState<ExternalFolderGrant['access']>('read');
    const [saving, setSaving] = useState(false);
    const workspace =
        state.workspaces.find(({ path }) => path === (selected ?? state.draft.workspacePath)) ?? state.workspaces.at(0);
    const grants = state.settings?.externalFolderGrants ?? [];
    const save = async (next: ExternalFolderGrant[]): Promise<boolean> => {
        setSaving(true);
        try {
            const response = await updateSettings({ externalFolderGrants: next });
            app.set((current) => ({
                settings: current.settings
                    ? { ...current.settings, externalFolderGrants: response.externalFolderGrants }
                    : response,
            }));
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
                    onClick={() => {
                        window.htp
                            ?.pickFolder('Choose an external folder')
                            .then((picked) => {
                                if (picked) {
                                    setPath(picked);
                                }
                            })
                            .catch((error: unknown) => app.fail(error, 'Choosing an external folder'));
                    }}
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
                            onClick={() => {
                                void save(grants.filter((item) => item !== grant));
                            }}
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
    settings,
    personalities,
    updateSettings,
}: {
    readonly app: AppController;
    readonly settings: AppSettings;
    readonly personalities: readonly PersonalityInfo[];
    readonly updateSettings: UpdateSettings;
}): React.ReactNode {
    const value = settings.systemPrompt;
    const saved = value ?? DEFAULT_SYSTEM_PROMPT;
    const [draft, setDraft] = useState(saved);
    const [personalityId, setPersonalityId] = useState(settings.personalityId ?? null);
    const [disabledSections, setDisabledSections] = useState(settings.disabledSystemPromptSections ?? []);
    const [sectionDrafts, setSectionDrafts] = useState(settings.systemPromptSectionText ?? {});
    const [saving, setSaving] = useState(false);
    const personality = personalities.find(({ id }) => id === personalityId);
    const savedSections = settings.disabledSystemPromptSections ?? [];
    const sectionKeys = Object.keys(SYSTEM_PROMPT_SECTIONS) as SystemPromptSection[];
    const dirty =
        draft !== saved ||
        personalityId !== (settings.personalityId ?? null) ||
        disabledSections.length !== savedSections.length ||
        disabledSections.some((section) => !savedSections.includes(section)) ||
        sectionKeys.some((section) => sectionDrafts[section] !== settings.systemPromptSectionText?.[section]);
    const save = async (patch: Partial<AppSettings>): Promise<void> => {
        setSaving(true);
        try {
            const response = await updateSettings(patch);
            setDraft(response.systemPrompt ?? DEFAULT_SYSTEM_PROMPT);
            if (patch.systemPromptSectionText !== undefined) {
                setSectionDrafts(response.systemPromptSectionText ?? {});
            }
            app.set((current) => ({
                settings: current.settings
                    ? {
                          ...current.settings,
                          systemPrompt: response.systemPrompt,
                          personalityId: response.personalityId,
                          disabledSystemPromptSections: response.disabledSystemPromptSections,
                          systemPromptSectionText: response.systemPromptSectionText,
                      }
                    : response,
            }));
        } catch (error) {
            app.fail(error, 'Saving the system prompt');
        } finally {
            setSaving(false);
        }
    };
    const subsections = Object.keys(TOOL_GUIDANCE_SECTIONS) as SystemPromptSection[];
    function renderSection(section: SystemPromptSection): React.ReactNode {
        const label = SYSTEM_PROMPT_SECTIONS[section];
        const defaultText = DEFAULT_PROMPT_SECTION_TEXT[section];
        const text = sectionDrafts[section] ?? defaultText;
        const dynamicContent: SystemPromptSectionText = DYNAMIC_PROMPT_SECTION_CONTENT;
        return (
            <div className="htp-system-prompt__section" key={section}>
                <Row label={label}>
                    <label className="cyber-switch">
                        <input
                            type="checkbox"
                            role="switch"
                            aria-label={label}
                            checked={!disabledSections.includes(section)}
                            disabled={saving}
                            onChange={(event) =>
                                setDisabledSections(
                                    event.currentTarget.checked
                                        ? disabledSections.filter((item) => item !== section)
                                        : [...disabledSections, section],
                                )
                            }
                        />
                        <span className="cyber-switch__track" />
                    </label>
                </Row>
                <details>
                    <summary>Edit {label.toLowerCase()}</summary>
                    <div className="htp-system-prompt__editor">
                        {dynamicContent[section] && (
                            <p className="htp-text-muted">
                                Use <code>{'{{content}}'}</code> to insert {dynamicContent[section]}.
                            </p>
                        )}
                        <textarea
                            className="cyber-textarea"
                            aria-label={`${label} text`}
                            rows={6}
                            value={text}
                            disabled={saving}
                            onChange={(event) =>
                                setSectionDrafts({ ...sectionDrafts, [section]: event.currentTarget.value })
                            }
                        />
                        <button
                            className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                            type="button"
                            disabled={saving || text === defaultText}
                            onClick={() => setSectionDrafts({ ...sectionDrafts, [section]: defaultText })}
                        >
                            Restore section default
                        </button>
                    </div>
                    {section === 'toolGuidance' && (
                        <div className="htp-system-prompt__subsections">
                            <h4 className="htp-settings__title">Subagent guidance</h4>
                            {subsections.map(renderSection)}
                        </div>
                    )}
                </details>
            </div>
        );
    }
    return (
        <form
            className="htp-system-prompt"
            onSubmit={(event) => {
                event.preventDefault();
                void save({
                    systemPrompt: draft.trim() && draft !== DEFAULT_SYSTEM_PROMPT ? draft : null,
                    personalityId,
                    disabledSystemPromptSections: disabledSections,
                    systemPromptSectionText: Object.fromEntries(
                        Object.entries(sectionDrafts).filter(
                            ([section, text]) =>
                                text.trim() && text !== DEFAULT_PROMPT_SECTION_TEXT[section as SystemPromptSection],
                        ),
                    ),
                });
            }}
        >
            <Row
                label="Personality"
                hint={
                    personality?.description ??
                    'Add a *.personality.md file to personalities/ in the app data directory or .htp/personalities/ in the workspace.'
                }
            >
                <select
                    className="cyber-select"
                    aria-label="Personality"
                    value={personalityId ?? ''}
                    disabled={saving}
                    onChange={(event) => setPersonalityId(event.currentTarget.value || null)}
                >
                    <option value="">None</option>
                    {personalityId && !personality && (
                        <option value={personalityId}>Unavailable in this workspace</option>
                    )}
                    {personalities.map(({ id, name, relativePath, scope }) => (
                        <option key={id} value={id}>
                            {name} ({scope === 'user' ? 'Personal' : 'Workspace'} · {relativePath})
                        </option>
                    ))}
                </select>
            </Row>
            <h3 className="htp-settings__title">Base system prompt</h3>
            <textarea
                className="cyber-textarea"
                aria-label="Base system prompt"
                rows={12}
                value={draft}
                disabled={saving}
                onChange={(event) => setDraft(event.currentTarget.value)}
            />
            <h3 className="htp-settings__title">Prompt sections</h3>
            {sectionKeys.filter((section) => !subsections.includes(section)).map(renderSection)}
            <div className="htp-row htp-row--wrap">
                <button className="cyber-btn cyber-btn--sm" type="submit" disabled={saving || !dirty}>
                    Save prompt
                </button>
                <button
                    className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                    type="button"
                    disabled={saving || draft === DEFAULT_SYSTEM_PROMPT}
                    onClick={() => {
                        if (value === null) {
                            setDraft(DEFAULT_SYSTEM_PROMPT);
                        } else {
                            void save({ systemPrompt: null });
                        }
                    }}
                >
                    Restore default
                </button>
            </div>
        </form>
    );
}

function TokenThreshold({
    label,
    value,
    fallback,
    onSave,
}: {
    readonly label: string;
    readonly value: number | null;
    readonly fallback: number;
    readonly onSave: (value: number | null) => void;
}): React.ReactNode {
    return (
        <Row
            label={label}
            hint="Auto uses legacy model-aware thresholds. Custom uses this token target, capped to fit the model budget."
        >
            <select
                className="cyber-select cyber-select--sm"
                aria-label={`${label} mode`}
                value={value === null ? 'auto' : 'custom'}
                onChange={(event) => onSave(event.currentTarget.value === 'auto' ? null : fallback)}
            >
                <option value="auto">Auto (legacy)</option>
                <option value="custom">Custom tokens</option>
            </select>
            {value !== null && (
                <NumberSetting
                    label={label}
                    value={value}
                    min={1}
                    max={MAX_COMPACTION_CONTEXT_TOKENS}
                    onSave={onSave}
                />
            )}
        </Row>
    );
}

export function SettingsView({ app }: { readonly app: AppController }): React.ReactNode {
    const state = useStore(app.store);
    const [theme, setTheme] = useState(loadTheme());
    const [activeTab, setActiveTab] = useState<(typeof SETTINGS_TABS)[number]['id']>('agent');
    const [saveTracker] = useState(() => ({
        versions: new Map<keyof AppSettings, number>(),
        outcomes: new Map<
            keyof AppSettings,
            Map<number, { status: 'pending' | 'success' | 'failure'; value?: unknown }>
        >(),
    }));
    const tabsId = useId();
    const settings = state.settings;
    useEffect(() => {
        if (activeTab === 'system-prompt') {
            void app.loadCustomizations();
        }
    }, [activeTab, app]);
    const tempView = useRef<AbortSignal>(undefined);
    const [tempSaving, setTempSaving] = useState(false);
    const [tempUnknown, setTempUnknown] = useState(true);
    const updateSettings: UpdateSettings = async (patch, expectedTemporaryDirectory) => {
        const requests = tempRequestsFor(app);
        const revision = ++requests.revision;
        ++requests.writes;
        try {
            const response = await app.api.updateSettings(patch, expectedTemporaryDirectory, AbortSignal.timeout(5000));
            if (requests.revision === revision) {
                app.set((current) => ({
                    settings: current.settings
                        ? {
                              ...current.settings,
                              temporaryDirectoryAvailable: response.temporaryDirectoryAvailable,
                              temporaryDirectoryPath: response.temporaryDirectoryPath,
                          }
                        : response,
                }));
            }
            return response;
        } finally {
            --requests.writes;
        }
    };
    const refreshTemporaryDirectory = useCallback(
        async (reconcile = false, signal?: AbortSignal) => {
            const requests = tempRequestsFor(app);
            if (!reconcile && (requests.writes || requests.reading)) {
                return;
            }
            if (signal?.aborted) {
                return;
            }
            const revision = ++requests.revision;
            requests.reading = revision;
            try {
                const timeout = AbortSignal.timeout(5000);
                const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
                const response = await app.api.getSettings(requestSignal);
                if (requests.revision === revision && !requestSignal.aborted) {
                    app.set((current) => ({
                        settings: current.settings
                            ? {
                                  ...current.settings,
                                  allowTemporaryDirectoryAccess: response.allowTemporaryDirectoryAccess,
                                  temporaryDirectoryAvailable: response.temporaryDirectoryAvailable,
                                  temporaryDirectoryPath: response.temporaryDirectoryPath,
                              }
                            : response,
                    }));
                    setTempUnknown(false);
                }
            } catch {
                // Poll again while this section is open. An ambiguous toggle remains unknown until a read succeeds.
            } finally {
                if (requests.reading === revision) {
                    requests.reading = 0;
                }
            }
        },
        [app],
    );
    useEffect(() => {
        if (activeTab !== 'workspace') {
            return undefined;
        }
        const abort = new AbortController();
        tempView.current = abort.signal;
        const refresh = () => {
            void refreshTemporaryDirectory(false, abort.signal);
        };
        const initial = setTimeout(refresh, 0);
        const timer = setInterval(refresh, 2000);
        return () => {
            abort.abort();
            tempView.current = undefined;
            clearTimeout(initial);
            clearInterval(timer);
        };
    }, [activeTab, refreshTemporaryDirectory]);
    const saveTemporaryDirectory = async (enabled: boolean): Promise<void> => {
        const view = tempView.current;
        setTempSaving(true);
        try {
            const response = await updateSettings(
                { allowTemporaryDirectoryAccess: enabled },
                enabled ? settings?.temporaryDirectoryPath : undefined,
            );
            app.set((current) => ({
                settings: current.settings
                    ? { ...current.settings, allowTemporaryDirectoryAccess: response.allowTemporaryDirectoryAccess }
                    : response,
            }));
        } catch (error) {
            setTempUnknown(true);
            await refreshTemporaryDirectory(true, view);
            app.fail(error, 'Saving temporary directory access');
        } finally {
            setTempSaving(false);
        }
    };
    const temporaryDirectoryAccess = settings?.allowTemporaryDirectoryAccess === true;
    let temporaryDirectoryAccessLabel = temporaryDirectoryAccess ? 'On' : 'Off';
    if (tempUnknown) {
        temporaryDirectoryAccessLabel = 'Access unknown';
    } else if (settings?.temporaryDirectoryAvailable === false) {
        temporaryDirectoryAccessLabel = temporaryDirectoryAccess ? 'Access suspended' : 'Directory unavailable';
    }
    const coAuthor = settings?.gitCoAuthor ?? DEFAULT_GIT_CO_AUTHOR;
    const save = (patch: Partial<AppSettings>): void => {
        const versions = new Map<keyof AppSettings, number>();
        const keys = Object.keys(patch) as (keyof AppSettings)[];
        for (const key of keys) {
            const version = (saveTracker.versions.get(key) ?? 0) + 1;
            saveTracker.versions.set(key, version);
            let outcomes = saveTracker.outcomes.get(key);
            if (!outcomes) {
                outcomes = new Map();
                saveTracker.outcomes.set(key, outcomes);
            }
            outcomes.set(version, { status: 'pending' });
            versions.set(key, version);
        }
        void updateSettings(patch).then(
            (response) => {
                for (const [key, version] of versions) {
                    saveTracker.outcomes.get(key)?.set(version, { status: 'success', value: response[key] });
                }
                app.set((current) => {
                    const updates: Partial<AppSettings> = {};
                    for (const [key] of versions) {
                        const outcomes = saveTracker.outcomes.get(key)!;
                        const latestVersion = saveTracker.versions.get(key)!;
                        const latest = outcomes.get(latestVersion)!;
                        let acknowledged;
                        if (latest.status === 'failure') {
                            acknowledged = [...outcomes.entries()]
                                .filter(
                                    ([candidate, outcome]) => candidate < latestVersion && outcome.status === 'success',
                                )
                                .sort(([a], [b]) => b - a)
                                .at(0)?.[1];
                        } else if (latest.status === 'success') {
                            acknowledged = latest;
                        } else {
                            acknowledged = undefined;
                        }
                        if (acknowledged) {
                            Object.assign(updates, { [key]: acknowledged.value });
                        }
                    }
                    return {
                        settings: current.settings ? { ...current.settings, ...updates } : response,
                    };
                });
            },
            (error: unknown) => {
                for (const [key, version] of versions) {
                    saveTracker.outcomes.get(key)?.set(version, { status: 'failure' });
                }
                app.set((current) => {
                    const updates: Partial<AppSettings> = {};
                    for (const [key] of versions) {
                        const latestVersion = saveTracker.versions.get(key)!;
                        if (saveTracker.outcomes.get(key)?.get(latestVersion)?.status !== 'failure') {
                            continue;
                        }
                        const acknowledged = [...saveTracker.outcomes.get(key)!.entries()]
                            .filter(([candidate, outcome]) => candidate < latestVersion && outcome.status === 'success')
                            .sort(([a], [b]) => b - a)
                            .at(0)?.[1];
                        if (acknowledged) {
                            Object.assign(updates, { [key]: acknowledged.value });
                        }
                    }
                    return current.settings && Object.keys(updates).length
                        ? { settings: { ...current.settings, ...updates } }
                        : {};
                });
                app.fail(error, 'Saving settings');
            },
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
                    const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
                    tabs.at(next)?.focus();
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
            </SettingsPanel>
            <SettingsPanel id={`${tabsId}-system-prompt`} active={activeTab === 'system-prompt'}>
                <Section title="System prompt">
                    {settings && (
                        <SystemPromptSetting
                            key={JSON.stringify([
                                settings.personalityId,
                                settings.disabledSystemPromptSections,
                                settings.systemPromptSectionText,
                            ])}
                            app={app}
                            settings={settings}
                            personalities={state.customizations?.personalities ?? []}
                            updateSettings={updateSettings}
                        />
                    )}
                </Section>
            </SettingsPanel>
            <SettingsPanel id={`${tabsId}-compaction`} active={activeTab === 'compaction'}>
                <Section title="Context compaction">
                    <Row label="Compaction strategy" hint="Choose how older conversation turns are compressed.">
                        <select
                            className="cyber-select cyber-select--sm"
                            aria-label="Compaction strategy"
                            value={settings?.compactionStrategy ?? 'observational'}
                            onChange={(event) =>
                                save({
                                    compactionStrategy: event.currentTarget.value as 'observational' | 'pi' | 'codex',
                                })
                            }
                        >
                            <option value="observational">Observational Memory</option>
                            <option value="pi">Pi</option>
                            <option value="codex">Codex</option>
                        </select>
                    </Row>
                    <p className="htp-text-muted">{strategyDescription(settings?.compactionStrategy)}</p>
                    <Row
                        label={
                            settings?.compactionStrategy === 'observational' || !settings?.compactionStrategy
                                ? 'Observer model'
                                : 'Summarizing model'
                        }
                        hint={
                            settings?.compactionStrategy === 'observational' || !settings?.compactionStrategy
                                ? 'Creates observations from older turns when the conversation fills its context budget.'
                                : 'Summarizes older turns when the conversation fills its context budget.'
                        }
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
                    {(!settings?.compactionStrategy || settings.compactionStrategy === 'observational') && (
                        <>
                            <Row
                                label="Reflector model"
                                hint="Used to combine observations into a shorter summary. Empty follows the Observer model."
                            >
                                <ModelPicker
                                    models={state.models}
                                    value={settings?.compactionReflectorModelId ?? undefined}
                                    emptyLabel={settings?.compactionReflectorModelId ?? 'Use Observer model'}
                                    onSelect={(compactionReflectorModelId) => save({ compactionReflectorModelId })}
                                />
                                {settings?.compactionReflectorModelId && (
                                    <button
                                        type="button"
                                        className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                                        onClick={() => save({ compactionReflectorModelId: null })}
                                    >
                                        Use Observer model
                                    </button>
                                )}
                            </Row>
                            <TokenThreshold
                                label="Messages before observation tokens"
                                value={settings?.compactionMessageTokens ?? null}
                                fallback={DEFAULT_OBSERVATION_MESSAGE_TOKENS}
                                onSave={(compactionMessageTokens) => save({ compactionMessageTokens })}
                            />
                            <TokenThreshold
                                label="Observations before reflection tokens"
                                value={settings?.compactionObservationTokens ?? null}
                                fallback={DEFAULT_REFLECTION_OBSERVATION_TOKENS}
                                onSave={(compactionObservationTokens) => save({ compactionObservationTokens })}
                            />
                            {(settings?.compactionMessageTokens === null ||
                                settings?.compactionMessageTokens === undefined) && (
                                <Row
                                    label="Legacy threshold"
                                    hint="Percentage used by automatic Observational Memory thresholds."
                                >
                                    <NumberSetting
                                        label="Compaction threshold percentage"
                                        value={
                                            settings?.compactionThresholdPercent ?? DEFAULT_COMPACTION_THRESHOLD_PERCENT
                                        }
                                        min={1}
                                        max={100}
                                        onSave={(compactionThresholdPercent) => save({ compactionThresholdPercent })}
                                    />
                                    <span aria-hidden="true">%</span>
                                </Row>
                            )}
                            <Row
                                label="Caveman observations"
                                hint="Use shorter, compressed phrasing for saved observations."
                            >
                                <label className="cyber-switch">
                                    <input
                                        type="checkbox"
                                        role="switch"
                                        aria-label="Caveman observations"
                                        checked={settings?.compactionCaveman === true}
                                        onChange={(event) => save({ compactionCaveman: event.currentTarget.checked })}
                                    />
                                    <span className="cyber-switch__track" />
                                    <span className="cyber-switch__label">
                                        {settings?.compactionCaveman ? 'On' : 'Off'}
                                    </span>
                                </label>
                            </Row>
                            <Row
                                label="Observe attachments"
                                hint="Default forwards images and PDFs. Auto follows Observer model support."
                            >
                                <select
                                    className="cyber-select cyber-select--sm"
                                    aria-label="Observe attachments"
                                    value={observeOption(settings?.compactionObserveAttachments)}
                                    onChange={(event) =>
                                        save({
                                            compactionObserveAttachments: parseObserveOption(event.currentTarget.value),
                                        })
                                    }
                                >
                                    <option value="sdk-default">Images and PDFs (default)</option>
                                    <option value="auto">Auto</option>
                                    <option value="true">On</option>
                                    <option value="false">Off</option>
                                </select>
                            </Row>
                        </>
                    )}
                    {settings?.compactionStrategy === 'pi' && (
                        <>
                            <Row
                                label="Reserve tokens"
                                hint="Reserve target before compaction starts; may be capped to fit the working context budget."
                            >
                                <NumberSetting
                                    label="Compaction reserve tokens"
                                    value={settings.compactionReserveTokens ?? DEFAULT_PI_RESERVE_TOKENS}
                                    min={0}
                                    max={MAX_COMPACTION_CONTEXT_TOKENS}
                                    onSave={(compactionReserveTokens) => save({ compactionReserveTokens })}
                                />
                            </Row>
                            <Row
                                label="Keep recent tokens"
                                hint="Target for recent raw conversation kept after compaction; may be capped for smaller model context windows."
                            >
                                <NumberSetting
                                    label="Keep recent tokens"
                                    value={settings.compactionKeepRecentTokens ?? DEFAULT_PI_KEEP_RECENT_TOKENS}
                                    min={0}
                                    max={MAX_COMPACTION_CONTEXT_TOKENS}
                                    onSave={(compactionKeepRecentTokens) => save({ compactionKeepRecentTokens })}
                                />
                            </Row>
                        </>
                    )}
                    {settings?.compactionStrategy === 'codex' && (
                        <>
                            <Row
                                label="Compaction trigger"
                                hint={
                                    settings.compactionCodexMaxTokens === null ||
                                    settings.compactionCodexMaxTokens === undefined
                                        ? `Auto: ${CODEX_CONTEXT_PERCENT}% of the available context window.`
                                        : 'Custom token cap for starting compaction.'
                                }
                            >
                                <select
                                    className="cyber-select cyber-select--sm"
                                    aria-label="Codex compaction trigger mode"
                                    value={
                                        settings.compactionCodexMaxTokens === null ||
                                        settings.compactionCodexMaxTokens === undefined
                                            ? 'auto'
                                            : 'custom'
                                    }
                                    onChange={(event) =>
                                        save({
                                            compactionCodexMaxTokens:
                                                event.currentTarget.value === 'auto'
                                                    ? null
                                                    : DEFAULT_COMPACTION_CONTEXT_TOKENS,
                                        })
                                    }
                                >
                                    <option value="auto">Auto (90%)</option>
                                    <option value="custom">Custom token cap</option>
                                </select>
                                {settings.compactionCodexMaxTokens !== null &&
                                    settings.compactionCodexMaxTokens !== undefined && (
                                        <NumberSetting
                                            label="Codex compaction max tokens"
                                            value={settings.compactionCodexMaxTokens}
                                            min={1}
                                            max={MAX_COMPACTION_CONTEXT_TOKENS}
                                            onSave={(compactionCodexMaxTokens) => save({ compactionCodexMaxTokens })}
                                        />
                                    )}
                            </Row>
                            <Row
                                label="Keep recent user tokens"
                                hint="Retains recent user requests for future turns, without keeping the full recent raw conversation tail."
                            >
                                <NumberSetting
                                    label="Keep recent user tokens"
                                    value={settings.compactionCodexKeepUserTokens ?? DEFAULT_CODEX_KEEP_USER_TOKENS}
                                    min={0}
                                    max={MAX_COMPACTION_CONTEXT_TOKENS}
                                    onSave={(compactionCodexKeepUserTokens) => save({ compactionCodexKeepUserTokens })}
                                />
                            </Row>
                        </>
                    )}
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
                </Section>
            </SettingsPanel>
            <SettingsPanel id={`${tabsId}-models`} active={activeTab === 'models'}>
                <Section title="Model capabilities">
                    <ModelCapabilitiesSettings app={app} active={activeTab === 'models'} />
                </Section>
                <Section title="Chat titles">
                    <Row
                        label="Title model"
                        hint="Generates a title from the conversation after its first completed turn."
                    >
                        <ModelPicker
                            models={state.models}
                            value={settings?.titleModelId ?? undefined}
                            emptyLabel={settings?.titleModelId ?? 'Use conversation model'}
                            disabled={!settings}
                            onSelect={(titleModelId) => save({ titleModelId })}
                        />
                        {settings?.titleModelId && (
                            <button
                                type="button"
                                className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                                onClick={() => save({ titleModelId: null })}
                            >
                                Use conversation model
                            </button>
                        )}
                    </Row>
                </Section>
                {(
                    [
                        {
                            key: 'classifierModelId',
                            title: 'Model router classification',
                            label: 'Classifier model',
                            hint: 'Used on the first request when multiple routes are eligible. Only verified choice-capable decision models are listed. Classification sends the current request to the selected provider and may add cost and latency.',
                        },
                        {
                            key: 'agentRouterClassifierModelId',
                            title: 'Agent router classification',
                            label: 'Agent router classifier model',
                            hint: 'Used by Agent Router to match the next message against agent descriptions. The message and descriptions are sent to the selected provider.',
                        },
                    ] as const
                ).map(({ key, title, label, hint }) => (
                    <Section key={key} title={title}>
                        <Row label={label} hint={hint}>
                            <select
                                className="cyber-select cyber-select--sm"
                                aria-label={label}
                                disabled={!settings}
                                value={settings?.[key] ?? ''}
                                onChange={(event) => save({ [key]: event.currentTarget.value || null })}
                            >
                                <option value="">Not configured</option>
                                {settings?.[key] &&
                                    !state.classifierModels.some((model) => model.id === settings[key]) && (
                                        <option value={settings[key]} disabled>
                                            {settings[key]} (unavailable)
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
                ))}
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
            <SettingsPanel id={`${tabsId}-a2a`} active={activeTab === 'a2a'}>
                {state.runtime && activeTab === 'a2a' && <A2aSettings app={app} workspaces={state.workspaces} />}
            </SettingsPanel>
            <SettingsPanel id={`${tabsId}-mergery`} active={activeTab === 'mergery'}>
                {activeTab === 'mergery' && (
                    <MergerySettings
                        app={app}
                        workspaces={state.workspaces}
                        models={state.models}
                        routers={state.modelRouters}
                    />
                )}
            </SettingsPanel>
            <SettingsPanel id={`${tabsId}-workspace`} active={activeTab === 'workspace'}>
                <Section title="External folders">
                    <Row
                        label="Allow access to the system temporary directory"
                        hint="Grants read/write access to the entire system temporary directory in every workspace, even if a folder inside it is listed as read-only or has no individual grant. If the directory changes, turn this off and back on to approve the new location."
                    >
                        <label className="cyber-switch">
                            <input
                                type="checkbox"
                                role="switch"
                                aria-label="Allow access to the system temporary directory"
                                checked={temporaryDirectoryAccess}
                                disabled={
                                    tempSaving ||
                                    tempUnknown ||
                                    (!temporaryDirectoryAccess && !settings?.temporaryDirectoryPath)
                                }
                                onChange={(event) => {
                                    void saveTemporaryDirectory(event.currentTarget.checked);
                                }}
                            />
                            <span className="cyber-switch__track" />
                            <span className="cyber-switch__label">{temporaryDirectoryAccessLabel}</span>
                        </label>
                        {!tempUnknown && settings?.temporaryDirectoryPath && (
                            <code aria-label="System temporary directory path">{settings.temporaryDirectoryPath}</code>
                        )}
                    </Row>
                    <ExternalFolders app={app} updateSettings={updateSettings} />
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
                    <Row
                        label="Trace retention (days)"
                        hint="Automatically delete older local traces and their telemetry."
                    >
                        <NumberSetting
                            label="Trace retention (days)"
                            value={settings?.traceRetentionDays ?? DEFAULT_TRACE_RETENTION_DAYS}
                            min={1}
                            max={MAX_TRACE_RETENTION_DAYS}
                            onSave={(traceRetentionDays) => save({ traceRetentionDays })}
                        />
                    </Row>
                    <Row label="Runtime data" hint="Conversations, settings and logs live here.">
                        <button
                            type="button"
                            className="htp-link"
                            title="Open the data folder"
                            onClick={() => {
                                void window.htp?.showItemInFolder(`${state.runtime?.dataDir ?? ''}/logs/runtime.log`);
                            }}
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
            <SettingsPanel id={`${tabsId}-sandboxes`} active={activeTab === 'sandboxes'}>
                {settings && (
                    <DockerSandboxSettings
                        configuration={settings.dockerSandboxes ?? { profiles: [], assignments: [] }}
                        workspacePaths={[
                            ...state.workspaces.map(({ path }) => path).filter(Boolean),
                            ...(state.runtime?.recentWorkspaces ?? []),
                        ]}
                        activeWorkspace={state.draft.workspacePath}
                        onSave={async (dockerSandboxes) => {
                            const response = await updateSettings({ dockerSandboxes });
                            app.set((current) => ({
                                settings: current.settings
                                    ? { ...current.settings, dockerSandboxes: response.dockerSandboxes }
                                    : response,
                            }));
                        }}
                    />
                )}
            </SettingsPanel>
            <SettingsPanel id={`${tabsId}-interface`} active={activeTab === 'interface'}>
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
                            onChange={(event) =>
                                save({ terminalIgnoreBracketedPasteMode: event.currentTarget.checked })
                            }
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
            </SettingsPanel>
        </div>
    );
}
