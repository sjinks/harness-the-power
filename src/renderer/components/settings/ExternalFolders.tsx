import { useState } from 'react';
import type { ExternalFolderGrant } from '../../../shared/protocol';
import type { AppController } from '../../state/controller';
import { useStore } from '../../state/store';
import type { UpdateSettings } from './settingsPersistence';

export function ExternalFolders({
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
                Grants apply to this workspace&apos;s file tools, including Telegram. Read-only by default.
            </p>
            <label className="htp-external-folders__workspace">
                Workspace
                <select
                    className="cyber-select cyber-select--sm"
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
                className="htp-external-folders__form"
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
                <div className="htp-row htp-row--wrap htp-external-folders__path">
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
                </div>
                <div className="htp-row htp-row--wrap">
                    <label className="cyber-checkbox">
                        <input
                            type="checkbox"
                            checked={access === 'write'}
                            disabled={saving}
                            onChange={(event) => setAccess(event.currentTarget.checked ? 'write' : 'read')}
                        />
                        <span className="cyber-checkbox__box" aria-hidden="true" />
                        <span className="cyber-checkbox__label">Allow write access</span>
                    </label>
                    <button type="submit" className="cyber-btn cyber-btn--sm" disabled={!path.trim() || saving}>
                        Add folder
                    </button>
                </div>
            </form>
            {grants
                .filter(({ workspacePath }) => workspacePath === workspace.path)
                .map((grant) => (
                    <div className="htp-row htp-row--wrap htp-external-folders__grant" key={grant.path}>
                        <code>{grant.path}</code>
                        <select
                            className="cyber-select cyber-select--sm"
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
