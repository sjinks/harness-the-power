import { useState } from 'react';
import { DEFAULT_SYSTEM_PROMPT } from '../../../runtime/prompts/default-system-prompt';
import { DEFAULT_PROMPT_SECTION_TEXT, DYNAMIC_PROMPT_SECTION_CONTENT } from '../../../runtime/prompts/agent-prompt';
import type { AppSettings } from '../../../shared/protocol';
import {
    type PersonalityInfo,
    SYSTEM_PROMPT_SECTIONS,
    type SystemPromptSection,
    type SystemPromptSectionText,
    TOOL_GUIDANCE_SECTIONS,
} from '../../../shared/system-prompt';
import type { AppController } from '../../state/controller';
import { Row, Section } from './SettingsLayout';
import type { UpdateSettings } from './settingsPersistence';

/** Editable system prompt and section drafts; persistence stays with the settings view. */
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

export function SystemPromptSettings({
    app,
    settings,
    personalities,
    updateSettings,
}: {
    readonly app: AppController;
    readonly settings: AppSettings | null;
    readonly personalities: readonly PersonalityInfo[];
    readonly updateSettings: UpdateSettings;
}): React.ReactNode {
    return (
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
                    personalities={personalities}
                    updateSettings={updateSettings}
                />
            )}
        </Section>
    );
}
