import { DEFAULT_TRACE_RETENTION_DAYS, MAX_TRACE_RETENTION_DAYS } from '../../../shared/protocol';
import type { AppState } from '../../state/app';
import type { AppController } from '../../state/controller';
import { Icon } from '../ui';
import { ExternalFolders } from './ExternalFolders';
import { NumberSetting, Row, Section } from './SettingsLayout';
import { type SaveSettings, type UpdateSettings, useTemporaryDirectoryAccess } from './settingsPersistence';

export function WorkspaceDataSettings({
    app,
    state,
    active,
    save,
    updateSettings,
}: {
    readonly app: AppController;
    readonly state: Pick<AppState, 'settings' | 'runtime'>;
    readonly active: boolean;
    readonly save: SaveSettings;
    readonly updateSettings: UpdateSettings;
}): React.ReactNode {
    const settings = state.settings;
    const { tempSaving, tempUnknown, temporaryDirectoryAccess, temporaryDirectoryAccessLabel, saveTemporaryDirectory } =
        useTemporaryDirectoryAccess(app, active, settings, updateSettings);

    return (
        <>
            <Section title="External folders">
                <Row
                    label="Allow access to the system temporary directory"
                    hint="Grants read/write access to the entire system temporary directory for local execution in every workspace, even if a folder inside it is listed as read-only or has no individual grant. For Docker, enables file tools in /htp-scratch and, if explicitly enabled on the Docker profile, its private /tmp volume (never host /tmp). The Docker scratch permission follows the saved switch even if host access is suspended. If the host directory changes, turn this off and back on to approve the new location."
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
                <Row label="Trace retention (days)" hint="Automatically delete older local traces and their telemetry.">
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
        </>
    );
}
