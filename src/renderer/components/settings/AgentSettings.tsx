import { DEFAULT_EXECUTION_SETTINGS, EXECUTION_SETTING_RANGES } from '../../../shared/execution-limits';
import {
    type AppSettings,
    DEFAULT_GIT_CO_AUTHOR,
    type ModelInfo,
    type PermissionPreset,
} from '../../../shared/protocol';
import { ModelPicker, PermissionPicker } from '../pickers';
import { NumberSetting, Row, Section } from './SettingsLayout';
import type { SaveSettings } from './settingsPersistence';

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

export function AgentSettings({
    settings,
    models,
    save,
}: {
    readonly settings: AppSettings | null;
    readonly models: ModelInfo[];
    readonly save: SaveSettings;
}): React.ReactNode {
    const coAuthor = settings?.gitCoAuthor ?? DEFAULT_GIT_CO_AUTHOR;

    return (
        <>
            <Section title="New sessions">
                <Row
                    label="Permissions"
                    hint="Default for new desktop conversations. Connector and automation conversations require their own explicit external host file approval."
                >
                    <PermissionPicker
                        value={settings?.permissionPreset ?? 'manual'}
                        externalHostFilesApproved={settings?.allowExternalHostFilesByDefault === true}
                        onSelect={(preset: PermissionPreset) =>
                            save({ permissionPreset: preset, allowExternalHostFilesByDefault: preset === 'allow-all' })
                        }
                    />
                </Row>
                <Row
                    label="Default model"
                    hint="Used when a session does not name a model. Empty means the most recently used model."
                >
                    <ModelPicker
                        models={models}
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
                    Changes apply to new executions, not work already running. Paused goals still require an explicit
                    resume. Enter whole numbers within each field's range.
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
        </>
    );
}
