import { type ReactNode, useState } from 'react';
import {
    type DockerSandboxSettings as Configuration,
    DEFAULT_DOCKER_IMAGE,
    DOCKER_WORKSPACE_DIRECTORY,
    type DockerSandboxProfile,
} from '../../shared/docker-sandboxes';

const newProfile = (): DockerSandboxProfile => ({
    id: crypto.randomUUID(),
    name: '',
    image: DEFAULT_DOCKER_IMAGE,
    mounts: [],
    env: {},
});

function parseEnvironment(text: string): Record<string, string> {
    const variables = new Map<string, string>();
    for (const line of text.split('\n')) {
        if (!line.trim()) {
            continue;
        }
        const separator = line.indexOf('=');
        const name = line.slice(0, separator);
        if (separator < 1 || !/^[a-zA-Z_]\w*$/u.test(name) || variables.has(name)) {
            throw new Error('Enter one unique NAME=value per line.');
        }
        variables.set(name, line.slice(separator + 1));
    }
    return Object.fromEntries(variables);
}

export function DockerSandboxSettings({
    configuration,
    workspacePaths,
    activeWorkspace,
    onSave,
}: {
    readonly configuration: Configuration;
    readonly workspacePaths: readonly string[];
    readonly activeWorkspace?: string;
    readonly onSave: (configuration: Configuration) => Promise<void>;
}): ReactNode {
    const { profiles, assignments } = configuration;
    const [draft, setDraft] = useState(newProfile);
    const [environment, setEnvironment] = useState('');
    const [selectedWorkspace, selectWorkspace] = useState<string>();
    const [saving, setSaving] = useState(false);
    const [status, setStatus] = useState<{ message: string; error?: boolean }>();
    const editing = profiles.some(({ id }) => id === draft.id);
    const assigned = assignments.some(({ profileId }) => profileId === draft.id);
    const paths = [...new Set([...workspacePaths, ...assignments.map(({ workspacePath }) => workspacePath)])];
    const workspace = paths.find((path) => path === (selectedWorkspace ?? activeWorkspace)) ?? paths[0];
    const assignedProfile = assignments.find(({ workspacePath }) => workspacePath === workspace)?.profileId ?? '';

    const update = (patch: Partial<DockerSandboxProfile>) => setDraft((current) => ({ ...current, ...patch }));
    const choose = (profile = newProfile()): void => {
        setDraft(profile);
        setEnvironment(
            Object.entries(profile.env)
                .map(([name, value]) => `${name}=${value}`)
                .join('\n'),
        );
        setStatus(undefined);
    };
    const save = async (next: Configuration): Promise<boolean> => {
        setSaving(true);
        setStatus(undefined);
        try {
            await onSave(next);
            setStatus({ message: 'Sandbox settings saved.' });
            return true;
        } catch (error) {
            setStatus({ message: error instanceof Error ? error.message : String(error), error: true });
            return false;
        } finally {
            setSaving(false);
        }
    };
    const assign = (workspacePath: string, profileId = ''): void => {
        const remaining = assignments.filter((entry) => entry.workspacePath !== workspacePath);
        void save({
            profiles,
            assignments: profileId ? [...remaining, { workspacePath, profileId }] : remaining,
        });
    };

    return (
        <>
            <section className="htp-settings__section">
                <h3 className="htp-settings__title">Docker sandbox profiles</h3>
                <p className="htp-text-muted">
                    Agent shell commands use local Docker. Workspace files are mounted read/write at{' '}
                    <code>{DOCKER_WORKSPACE_DIRECTORY}</code>. The desktop terminal, file tools, hooks, MCP and LSP
                    continue to use the host.
                </p>
                <form
                    onSubmit={(event) => {
                        event.preventDefault();
                        try {
                            const profile = { ...draft, env: parseEnvironment(environment) };
                            void save({
                                profiles: editing
                                    ? profiles.map((item) => (item.id === profile.id ? profile : item))
                                    : [...profiles, profile],
                                assignments,
                            });
                        } catch (error) {
                            setStatus({ message: String(error), error: true });
                        }
                    }}
                >
                    <fieldset className="htp-sandbox-fields" disabled={saving}>
                        <label>
                            Profile
                            <select
                                className="cyber-select cyber-select--sm"
                                value={editing ? draft.id : ''}
                                onChange={(event) => choose(profiles.find(({ id }) => id === event.target.value))}
                            >
                                <option value="">New Docker sandbox</option>
                                {profiles.map(({ id, name }) => (
                                    <option key={id} value={id}>
                                        {name}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <label>
                            Name
                            <input
                                className="cyber-input cyber-input--sm"
                                required
                                value={draft.name}
                                onChange={(event) => update({ name: event.target.value })}
                            />
                        </label>
                        <label>
                            Image
                            <input
                                className="cyber-input cyber-input--sm"
                                required
                                value={draft.image}
                                onChange={(event) => update({ image: event.target.value })}
                            />
                        </label>
                        <div className="htp-text-muted">
                            Use an image with a shell and support for <code>sleep infinity</code>.
                        </div>
                        {editing && (
                            <div className="htp-text-muted">
                                Profile ID <code>{draft.id}</code>
                            </div>
                        )}
                        <label>
                            Environment variables
                            <textarea
                                className="cyber-textarea"
                                rows={3}
                                spellCheck={false}
                                placeholder="NODE_ENV=development"
                                value={environment}
                                onChange={(event) => setEnvironment(event.target.value)}
                            />
                        </label>
                        <div className="htp-text-muted">
                            Enter one NAME=value per line. Values are stored in local settings.
                        </div>
                        <fieldset className="htp-sandbox-fields">
                            <legend>Bind mounts</legend>
                            {draft.mounts.map((mount, index) => {
                                const updateMount = (patch: Partial<typeof mount>) =>
                                    update({
                                        mounts: draft.mounts.map((item, position) =>
                                            position === index ? { ...item, ...patch } : item,
                                        ),
                                    });
                                return (
                                    <div className="htp-sandbox-mount" key={index}>
                                        <label>
                                            Host path
                                            <input
                                                className="cyber-input cyber-input--sm"
                                                required
                                                value={mount.source}
                                                onChange={(event) => updateMount({ source: event.target.value })}
                                            />
                                        </label>
                                        <label>
                                            Container path
                                            <input
                                                className="cyber-input cyber-input--sm"
                                                required
                                                placeholder="/data"
                                                value={mount.target}
                                                onChange={(event) => updateMount({ target: event.target.value })}
                                            />
                                        </label>
                                        <label>
                                            <input
                                                type="checkbox"
                                                checked={mount.readOnly}
                                                onChange={(event) => updateMount({ readOnly: event.target.checked })}
                                            />
                                            Read-only
                                        </label>
                                        <button
                                            type="button"
                                            className="cyber-btn"
                                            onClick={() =>
                                                update({
                                                    mounts: draft.mounts.filter((_, position) => position !== index),
                                                })
                                            }
                                        >
                                            Remove mount
                                        </button>
                                    </div>
                                );
                            })}
                            <div>
                                <button
                                    type="button"
                                    className="cyber-btn"
                                    onClick={() =>
                                        update({
                                            mounts: [...draft.mounts, { source: '', target: '', readOnly: true }],
                                        })
                                    }
                                >
                                    Add mount
                                </button>
                            </div>
                        </fieldset>
                        <fieldset className="htp-sandbox-fields">
                            <legend>Resource limits</legend>
                            <div className="htp-sandbox-limits">
                                {(
                                    [
                                        ['memoryMiB', 'Memory (MiB)', 6, 1],
                                        ['cpus', 'CPUs', 0.01, 0.01],
                                        ['pidsLimit', 'Process limit', 1, 1],
                                    ] as const
                                ).map(([field, label, min, step]) => (
                                    <label key={field}>
                                        {label}
                                        <input
                                            className="cyber-input cyber-input--sm"
                                            type="number"
                                            min={min}
                                            step={step}
                                            placeholder="Docker default"
                                            value={draft[field] ?? ''}
                                            onChange={(event) =>
                                                update({
                                                    [field]:
                                                        event.target.value === ''
                                                            ? undefined
                                                            : event.target.valueAsNumber,
                                                })
                                            }
                                        />
                                    </label>
                                ))}
                            </div>
                        </fieldset>
                        <div className="htp-sandbox-actions">
                            <button type="submit" className="cyber-btn">
                                {editing ? 'Save profile' : 'Create profile'}
                            </button>
                            {editing && (
                                <button
                                    type="button"
                                    className="cyber-btn"
                                    disabled={assigned}
                                    onClick={() => {
                                        void save({
                                            profiles: profiles.filter(({ id }) => id !== draft.id),
                                            assignments,
                                        }).then((removed) => {
                                            if (removed) {
                                                choose();
                                            }
                                        });
                                    }}
                                >
                                    Delete profile
                                </button>
                            )}
                            {assigned && (
                                <span className="htp-text-muted">Unassign this profile before deleting it.</span>
                            )}
                        </div>
                    </fieldset>
                </form>
            </section>
            <section className="htp-settings__section">
                <h3 className="htp-settings__title">Workspace assignment</h3>
                {workspace ? (
                    <fieldset className="htp-sandbox-fields" disabled={saving}>
                        <label>
                            Workspace
                            <select
                                className="cyber-select cyber-select--sm"
                                value={workspace}
                                onChange={(event) => selectWorkspace(event.target.value)}
                            >
                                {paths.map((path) => (
                                    <option key={path} value={path}>
                                        {path}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <label>
                            Command execution
                            <select
                                className="cyber-select cyber-select--sm"
                                value={assignedProfile}
                                onChange={(event) => assign(workspace, event.target.value)}
                            >
                                <option value="">Local (host)</option>
                                {profiles.map(({ id, name }) => (
                                    <option key={id} value={id}>
                                        {name}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <div className="htp-text-muted">
                            Changes take effect on the next run after active runs finish.
                        </div>
                    </fieldset>
                ) : (
                    <p className="htp-text-muted">Open a workspace to assign a sandbox.</p>
                )}
                {assignments.length > 0 ? (
                    <table className="cyber-table htp-sandbox-assignments" aria-label="Current sandbox assignments">
                        <thead>
                            <tr>
                                <th scope="col">Workspace</th>
                                <th scope="col">Sandbox profile</th>
                                <th scope="col">Actions</th>
                            </tr>
                        </thead>
                        <tbody>
                            {assignments.map(({ workspacePath, profileId }) => (
                                <tr key={workspacePath}>
                                    <th scope="row">{workspacePath}</th>
                                    <td>{profiles.find(({ id }) => id === profileId)?.name ?? profileId}</td>
                                    <td>
                                        <button
                                            type="button"
                                            className="cyber-btn"
                                            aria-label={`Remove sandbox assignment for ${workspacePath}`}
                                            disabled={saving}
                                            onClick={() => assign(workspacePath)}
                                        >
                                            Remove
                                        </button>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                ) : (
                    <p className="htp-text-muted">No workspaces are assigned a sandbox.</p>
                )}
                <div role={status?.error ? 'alert' : 'status'}>
                    {saving ? 'Saving sandbox settings…' : status?.message}
                </div>
            </section>
        </>
    );
}
