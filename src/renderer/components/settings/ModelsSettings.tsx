import type { AppState } from '../../state/app';
import type { AppController } from '../../state/controller';
import { ChatGptSettings } from '../ChatGptSettings';
import { ModelCapabilitiesSettings } from '../ModelCapabilitiesSettings';
import { ProviderKeySettings } from '../ProviderKeySettings';
import { ModelPicker } from '../pickers';
import { Alert } from '../ui';
import { Row, Section } from './SettingsLayout';
import type { SaveSettings } from './settingsPersistence';

export function ModelsSettings({
    app,
    state,
    active,
    save,
}: {
    readonly app: AppController;
    readonly state: Pick<AppState, 'settings' | 'models' | 'classifierModels' | 'runtime'>;
    readonly active: boolean;
    readonly save: SaveSettings;
}): React.ReactNode {
    const settings = state.settings;
    const localWarning =
        state.runtime?.ollama.reachable &&
        state.models.some((model) => model.hasApiKey && model.id.startsWith('ollama/'));
    const availableProviders = new Map(
        state.models.filter((model) => model.hasApiKey).map((model) => [model.provider, model.apiKeyEnvVar] as const),
    );

    return (
        <>
            <Section title="Model capabilities">
                <ModelCapabilitiesSettings app={app} active={active} />
            </Section>
            <Section title="Chat titles">
                <Row label="Title model" hint="Generates a title from the conversation after its first completed turn.">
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
                            {settings?.[key] && !state.classifierModels.some((model) => model.id === settings[key]) && (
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
                    hint="Saved keys use your system keyring. Global environment variables and app-level .env files work as a fallback."
                >
                    <ProviderKeySettings
                        models={state.models}
                        classifierModels={state.classifierModels}
                        active={active}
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
                        <span className="cyber-badge cyber-badge--sm cyber-badge--magenta">No providers available</span>
                    )}
                </Row>
                <Row label="Local models" hint={state.runtime ? `Ollama at ${state.runtime.ollama.url}` : undefined}>
                    <span
                        className={`cyber-badge cyber-badge--sm ${state.runtime?.ollama.reachable ? 'cyber-badge--green' : 'cyber-badge--chrome'}`}
                    >
                        {state.runtime?.ollama.reachable ? 'Running' : 'Not running'}
                    </span>
                </Row>
                {localWarning && (
                    <Alert tone="warning" title="Check the Ollama context length">
                        Agent prompts with tools need room. Start Ollama with <code>OLLAMA_CONTEXT_LENGTH=32768</code>{' '}
                        (the default is 4096) so instructions and tools are not cut off.
                    </Alert>
                )}
                {!localWarning &&
                    state.runtime &&
                    !state.runtime.ollama.reachable &&
                    state.models.every((model) => !model.hasApiKey) && (
                        <Alert tone="warning" title="No model is available">
                            Connect a ChatGPT account, add a provider key to the environment, or install Ollama and pull
                            a model such as <code>qwen3</code>.
                        </Alert>
                    )}
            </Section>
        </>
    );
}
