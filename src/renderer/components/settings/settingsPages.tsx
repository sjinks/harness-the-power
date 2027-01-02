import type { AppState } from '../../state/app';
import type { AppController } from '../../state/controller';
import { collectSettingsPages } from '../../lib/settings-pages';
import { connectorSettingsHosts } from './connectorSettingsHosts';
import { MergerySettings } from '../MergerySettings';
import { A2aSettings } from '../A2aSettings';
import { DockerSandboxSettings } from '../DockerSandboxSettings';
import { TelegramSettingsForm } from '../TelegramSettings';
import { AgentSettings } from './AgentSettings';
import { CompactionSettings } from './CompactionSettings';
import { InterfaceSettings } from './InterfaceSettings';
import { ModelsSettings } from './ModelsSettings';
import { SystemPromptSettings } from './SystemPromptSettings';
import { WorkspaceDataSettings } from './WorkspaceDataSettings';
import type { SaveSettings, UpdateSettings } from './settingsPersistence';

interface SettingsPageInputs {
    readonly app: AppController;
    readonly state: AppState;
    readonly activeTab: string;
    readonly save: SaveSettings;
    readonly updateSettings: UpdateSettings;
}

/** The renderer composition boundary binds trusted pages to their existing host data and operations. */
export function createSettingsPages({ app, state, activeTab, save, updateSettings }: SettingsPageInputs) {
    const settings = state.settings;
    const hosts = connectorSettingsHosts(app);

    return collectSettingsPages([
        {
            id: 'agent',
            label: 'Agent',
            mount: 'persistent',
            content: <AgentSettings settings={settings} models={state.models} save={save} />,
        },
        {
            id: 'system-prompt',
            label: 'System Prompt',
            mount: 'persistent',
            content: (
                <SystemPromptSettings
                    app={app}
                    settings={settings}
                    personalities={state.customizations?.personalities ?? []}
                    updateSettings={updateSettings}
                />
            ),
        },
        {
            id: 'compaction',
            label: 'Compaction',
            mount: 'persistent',
            content: <CompactionSettings settings={settings} models={state.models} save={save} />,
        },
        {
            id: 'models',
            label: 'Models',
            mount: 'persistent',
            content: <ModelsSettings app={app} state={state} active={activeTab === 'models'} save={save} />,
        },
        {
            id: 'telegram',
            label: 'Telegram',
            pluginId: 'htp.telegram',
            mount: 'persistent',
            content: state.runtime && <TelegramSettingsForm host={hosts.telegram} workspaces={state.workspaces} />,
        },
        {
            id: 'a2a',
            label: 'A2A',
            pluginId: 'htp.a2a',
            mount: 'active-only',
            content: state.runtime && <A2aSettings host={hosts.a2a} workspaces={state.workspaces} />,
        },
        {
            id: 'mergery',
            label: 'Mergery',
            pluginId: 'htp.mergery',
            mount: 'active-only',
            content: (
                <MergerySettings
                    app={app}
                    workspaces={state.workspaces}
                    models={state.models}
                    routers={state.modelRouters}
                />
            ),
        },
        {
            id: 'workspace',
            label: 'Workspace & data',
            mount: 'persistent',
            content: (
                <WorkspaceDataSettings
                    app={app}
                    state={state}
                    active={activeTab === 'workspace'}
                    save={save}
                    updateSettings={updateSettings}
                />
            ),
        },
        {
            id: 'sandboxes',
            label: 'Sandboxes',
            mount: 'persistent',
            content: settings && (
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
            ),
        },
        {
            id: 'interface',
            label: 'Interface',
            mount: 'persistent',
            content: <InterfaceSettings settings={settings} save={save} />,
        },
    ]);
}

export type SettingsTabId = ReturnType<typeof createSettingsPages>[number]['id'];
