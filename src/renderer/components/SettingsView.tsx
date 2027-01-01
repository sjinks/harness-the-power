import { useEffect, useId, useState } from 'react';
import type { AppController } from '../state/controller';
import { useStore } from '../state/store';
import { MergerySettings } from './MergerySettings';
import { A2aSettings } from './A2aSettings';
import { DockerSandboxSettings } from './DockerSandboxSettings';
import { TelegramSettingsForm } from './TelegramSettings';
import { AgentSettings } from './settings/AgentSettings';
import { CompactionSettings } from './settings/CompactionSettings';
import { InterfaceSettings } from './settings/InterfaceSettings';
import { ModelsSettings } from './settings/ModelsSettings';
import { SettingsPanel } from './settings/SettingsLayout';
import { type SettingsTabId, SettingsTabs } from './settings/SettingsTabs';
import { SystemPromptSettings } from './settings/SystemPromptSettings';
import { WorkspaceDataSettings } from './settings/WorkspaceDataSettings';
import { useSettingsPersistence } from './settings/settingsPersistence';

export function SettingsView({ app }: { readonly app: AppController }): React.ReactNode {
    const state = useStore(app.store);
    const [activeTab, setActiveTab] = useState<SettingsTabId>('agent');
    const tabsId = useId();
    const settings = state.settings;
    const { save, updateSettings } = useSettingsPersistence(app);

    useEffect(() => {
        if (activeTab === 'system-prompt') {
            void app.loadCustomizations();
        }
    }, [activeTab, app]);

    // Keep the panels mounted when hidden so in-flight saves and draft inputs
    // survive navigation. A2A and Mergery retain their opt-in active mounting.
    return (
        <div className="htp-view htp-settings">
            <header className="htp-view__header">
                <h2 className="htp-view__title">Settings</h2>
                <span className="htp-text-muted">Harness the Power {state.runtime?.version}</span>
            </header>
            <SettingsTabs tabsId={tabsId} activeTab={activeTab} onSelect={setActiveTab} />
            <SettingsPanel id={`${tabsId}-agent`} active={activeTab === 'agent'}>
                <AgentSettings settings={settings} models={state.models} save={save} />
            </SettingsPanel>
            <SettingsPanel id={`${tabsId}-system-prompt`} active={activeTab === 'system-prompt'}>
                <SystemPromptSettings
                    app={app}
                    settings={settings}
                    personalities={state.customizations?.personalities ?? []}
                    updateSettings={updateSettings}
                />
            </SettingsPanel>
            <SettingsPanel id={`${tabsId}-compaction`} active={activeTab === 'compaction'}>
                <CompactionSettings settings={settings} models={state.models} save={save} />
            </SettingsPanel>
            <SettingsPanel id={`${tabsId}-models`} active={activeTab === 'models'}>
                <ModelsSettings app={app} state={state} active={activeTab === 'models'} save={save} />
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
                <WorkspaceDataSettings
                    app={app}
                    state={state}
                    active={activeTab === 'workspace'}
                    save={save}
                    updateSettings={updateSettings}
                />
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
                <InterfaceSettings settings={settings} save={save} />
            </SettingsPanel>
        </div>
    );
}
