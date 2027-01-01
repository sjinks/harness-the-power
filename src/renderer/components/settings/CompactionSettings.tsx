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
} from '../../../shared/compaction';
import type { AppSettings, ModelInfo } from '../../../shared/protocol';
import { ModelPicker } from '../pickers';
import { NumberSetting, Row, Section } from './SettingsLayout';
import type { SaveSettings } from './settingsPersistence';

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

interface CompactionSettingsProps {
    readonly settings: AppSettings | null;
    readonly models: ModelInfo[];
    readonly save: SaveSettings;
}

function ObservationalSettings({ settings, models, save }: CompactionSettingsProps): React.ReactNode {
    return (
        <>
            <Row
                label="Reflector model"
                hint="Used to combine observations into a shorter summary. Empty follows the Observer model."
            >
                <ModelPicker
                    models={models}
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
            {(settings?.compactionMessageTokens === null || settings?.compactionMessageTokens === undefined) && (
                <Row label="Legacy threshold" hint="Percentage used by automatic Observational Memory thresholds.">
                    <NumberSetting
                        label="Compaction threshold percentage"
                        value={settings?.compactionThresholdPercent ?? DEFAULT_COMPACTION_THRESHOLD_PERCENT}
                        min={1}
                        max={100}
                        onSave={(compactionThresholdPercent) => save({ compactionThresholdPercent })}
                    />
                    <span aria-hidden="true">%</span>
                </Row>
            )}
            <Row label="Caveman observations" hint="Use shorter, compressed phrasing for saved observations.">
                <label className="cyber-switch">
                    <input
                        type="checkbox"
                        role="switch"
                        aria-label="Caveman observations"
                        checked={settings?.compactionCaveman === true}
                        onChange={(event) => save({ compactionCaveman: event.currentTarget.checked })}
                    />
                    <span className="cyber-switch__track" />
                    <span className="cyber-switch__label">{settings?.compactionCaveman ? 'On' : 'Off'}</span>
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
    );
}

function PiSettings({
    settings,
    save,
}: {
    readonly settings: AppSettings;
    readonly save: SaveSettings;
}): React.ReactNode {
    return (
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
    );
}

function CodexSettings({
    settings,
    save,
}: {
    readonly settings: AppSettings;
    readonly save: SaveSettings;
}): React.ReactNode {
    return (
        <>
            <Row
                label="Compaction trigger"
                hint={
                    settings.compactionCodexMaxTokens === null || settings.compactionCodexMaxTokens === undefined
                        ? `Auto: ${CODEX_CONTEXT_PERCENT}% of the available context window.`
                        : 'Custom token cap for starting compaction.'
                }
            >
                <select
                    className="cyber-select cyber-select--sm"
                    aria-label="Codex compaction trigger mode"
                    value={
                        settings.compactionCodexMaxTokens === null || settings.compactionCodexMaxTokens === undefined
                            ? 'auto'
                            : 'custom'
                    }
                    onChange={(event) =>
                        save({
                            compactionCodexMaxTokens:
                                event.currentTarget.value === 'auto' ? null : DEFAULT_COMPACTION_CONTEXT_TOKENS,
                        })
                    }
                >
                    <option value="auto">Auto (90%)</option>
                    <option value="custom">Custom token cap</option>
                </select>
                {settings.compactionCodexMaxTokens !== null && settings.compactionCodexMaxTokens !== undefined && (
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
    );
}

export function CompactionSettings({ settings, models, save }: CompactionSettingsProps): React.ReactNode {
    return (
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
                    models={models}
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
                <ObservationalSettings settings={settings} models={models} save={save} />
            )}
            {settings?.compactionStrategy === 'pi' && <PiSettings settings={settings} save={save} />}
            {settings?.compactionStrategy === 'codex' && <CodexSettings settings={settings} save={save} />}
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
                                event.currentTarget.value === 'custom' ? DEFAULT_CUSTOM_WORKING_CONTEXT_TOKENS : null,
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
    );
}
