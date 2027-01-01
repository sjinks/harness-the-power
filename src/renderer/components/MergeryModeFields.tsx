import { type ReactNode, useEffect, useState } from 'react';
import { MERGERY_MODES, MERGERY_SCRATCH_WORKSPACE, type MergeryModeId, isMergeryModeId } from '../../shared/mergery';
import type { ModeInfo, WorkspaceInfo } from '../../shared/protocol';
import type { AppController } from '../state/controller';

interface ModeCatalog {
    workspacePath: string;
    controllerId?: string;
    modes?: ModeInfo[];
}

/** Select only agents from this pairing's workspace (never the active desktop chat's catalog). */
export function MergeryModeFields({
    app,
    workspaces,
    initialWorkspacePath,
    initialModeId,
    children,
}: {
    readonly app: AppController;
    readonly workspaces: WorkspaceInfo[];
    readonly initialWorkspacePath: string;
    readonly initialModeId: MergeryModeId;
    readonly children: ReactNode;
}) {
    const [workspacePath, setWorkspacePath] = useState(initialWorkspacePath);
    const [modeId, setModeId] = useState(initialModeId);
    const [catalog, setCatalog] = useState<ModeCatalog>();
    const globalOnly = workspacePath === '' || workspacePath === MERGERY_SCRATCH_WORKSPACE;
    const target = globalOnly ? undefined : workspaces.find(({ path, trusted }) => path === workspacePath && trusted);
    const targetAvailable = globalOnly || target !== undefined;
    const controllerId = target?.controllerId;
    const [wasAvailable, setWasAvailable] = useState(targetAvailable);

    // Controller IDs are stable across reopening. Do not reuse an earlier
    // catalog when a closed or untrusted workspace becomes available again.
    if (wasAvailable !== targetAvailable) {
        setWasAvailable(targetAvailable);
        setCatalog(undefined);
    }

    useEffect(() => {
        if (!targetAvailable) {
            return undefined;
        }

        let current = true;
        // Scratch has a private, pairing-specific folder not known to this
        // form. Quick Chat's user-agent catalog is safe for its global choices;
        // the runtime validates the actual effective scratch workspace again.
        void app.api.modes(globalOnly ? undefined : workspacePath).then(
            (modes) => {
                if (current) {
                    setCatalog({ workspacePath, controllerId, modes });
                }
            },
            () => {
                if (current) {
                    setCatalog({ workspacePath, controllerId });
                }
            },
        );

        return () => {
            current = false;
        };
    }, [app, workspacePath, globalOnly, targetAvailable, controllerId]);

    const loaded =
        targetAvailable && catalog?.workspacePath === workspacePath && catalog.controllerId === controllerId
            ? catalog
            : undefined;
    const agents = (loaded?.modes ?? []).filter(({ id, kind }) => kind === 'custom-agent' && isMergeryModeId(id));
    const available = MERGERY_MODES.some(({ id }) => id === modeId) || agents.some(({ id }) => id === modeId);
    const loading = targetAvailable && !loaded;

    return (
        <>
            <label>
                Workspace
                <select
                    name="workspace"
                    className="cyber-select cyber-select--sm"
                    value={workspacePath}
                    onChange={(event) => {
                        setWorkspacePath(event.currentTarget.value);
                        setCatalog(undefined);

                        // A saved custom ID belongs to its selected workspace,
                        // even when another workspace has an agent of the same name.
                        if (modeId.startsWith('agent:')) {
                            setModeId('ask');
                        }
                    }}
                >
                    <option value={MERGERY_SCRATCH_WORKSPACE}>Mergery Scratch</option>
                    <option value="">Quick Chat</option>
                    {!targetAvailable && <option value={workspacePath}>{workspacePath} (unavailable)</option>}
                    {workspaces
                        .filter(({ trusted }) => trusted)
                        .map(({ name, path }) => (
                            <option key={path} value={path}>
                                {name}
                            </option>
                        ))}
                </select>
            </label>
            {children}
            <label>
                Agent mode
                <select
                    name="mode"
                    className="cyber-select cyber-select--sm"
                    value={available ? modeId : ''}
                    required
                    onChange={(event) => {
                        if (isMergeryModeId(event.currentTarget.value)) {
                            setModeId(event.currentTarget.value);
                        }
                    }}
                >
                    {!available && (
                        <option value="" disabled>
                            {loading ? `Loading saved agent ${modeId}…` : `Saved agent ${modeId} (unavailable)`}
                        </option>
                    )}
                    {MERGERY_MODES.map(({ id, label }) => (
                        <option key={id} value={id}>
                            {label}
                        </option>
                    ))}
                    {agents.length > 0 && (
                        <optgroup label="Custom agents">
                            {agents.map(({ id, name }) => (
                                <option key={id} value={id}>
                                    {name}
                                </option>
                            ))}
                        </optgroup>
                    )}
                </select>
                {loading && (
                    <span className="htp-text-muted" role="status">
                        Loading custom agents…
                    </span>
                )}
                {loaded && !loaded.modes && (
                    <span className="htp-text-muted" role="status">
                        Could not load custom agents. Reopen settings to retry.
                    </span>
                )}
            </label>
        </>
    );
}
