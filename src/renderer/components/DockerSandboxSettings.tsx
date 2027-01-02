import { type ReactNode, useState } from 'react';
import {
    type DockerSandboxSettings as Configuration,
    DEFAULT_DOCKER_IMAGE,
    DOCKER_WORKSPACE_DIRECTORY,
    type DockerSandboxProfile,
} from '../../shared/docker-sandboxes';
import { BindMountFields, ResourceLimitFields } from './sandboxes/ProfileFields';

type SandboxTarget = 'profile' | 'assignment' | `row:${string}`;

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
    const [saving, setSaving] = useState<SandboxTarget>();
    const [status, setStatus] = useState<{ target: SandboxTarget; message: string; error?: boolean }>();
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
    };

    const save = async (
        target: SandboxTarget,
        next: Configuration,
        message = target === 'profile' ? 'Profile saved.' : 'Workspace assignment saved.',
    ): Promise<boolean> => {
        setSaving(target);
        setStatus(undefined);

        try {
            await onSave(next);
            // A successful unassign removes its row, so announce it at the chooser.
            setStatus({ target: target.startsWith('row:') ? 'assignment' : target, message });

            return true;
        } catch (error) {
            setStatus({ target, message: error instanceof Error ? error.message : String(error), error: true });

            return false;
        } finally {
            setSaving(undefined);
        }
    };
    const assign = (workspacePath: string, profileId = '', target: SandboxTarget = 'assignment'): void => {
        const remaining = assignments.filter((entry) => entry.workspacePath !== workspacePath);
        void save(
            target,
            {
                profiles,
                assignments: profileId ? [...remaining, { workspacePath, profileId }] : remaining,
            },
            target === 'assignment' ? 'Workspace assignment saved.' : `Unassigned sandbox for ${workspacePath}.`,
        );
    };

    const feedback = (target: SandboxTarget): ReactNode => {
        const current = status?.target === target ? status : undefined;

        return (
            <div className="htp-sandbox-feedback" role={current?.error ? 'alert' : 'status'}>
                {saving === target ? 'Saving…' : current?.message}
            </div>
        );
    };

    return (
        <div className="htp-sandbox-layout">
            <p className="htp-sandbox-intro htp-text-muted">
                Agent shell commands use local Docker. Workspace files are mounted read/write at{' '}
                <code>{DOCKER_WORKSPACE_DIRECTORY}</code>. The desktop terminal, hooks, MCP and LSP continue to use the
                host. Agent file tools can also access verified private Docker scratch when temporary access is enabled.
            </p>
            <section className="htp-sandbox-card" aria-label="Docker sandbox profiles">
                <h3 className="htp-settings__title">Docker sandbox profiles</h3>
                <form
                    onSubmit={(event) => {
                        event.preventDefault();

                        try {
                            const profile = { ...draft, env: parseEnvironment(environment) };
                            void save('profile', {
                                profiles: editing
                                    ? profiles.map((item) => (item.id === profile.id ? profile : item))
                                    : [...profiles, profile],
                                assignments,
                            });
                        } catch (error) {
                            setStatus({ target: 'profile', message: String(error), error: true });
                        }
                    }}
                >
                    <fieldset className="htp-sandbox-fields" disabled={saving !== undefined}>
                        <label>
                            Profile
                            <select
                                className="cyber-select cyber-select--sm"
                                value={editing ? draft.id : ''}
                                onChange={(event) => {
                                    choose(profiles.find(({ id }) => id === event.target.value));
                                    setStatus(undefined);
                                }}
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
                            <details className="htp-sandbox-id htp-text-muted">
                                <summary>Profile ID</summary>
                                <code>{draft.id}</code>
                            </details>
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
                        <label className="cyber-checkbox">
                            <input
                                type="checkbox"
                                checked={draft.privateTmpVolume ?? false}
                                onChange={(event) => update({ privateTmpVolume: event.target.checked })}
                                aria-describedby="htp-private-tmp-hint"
                            />
                            <span className="cyber-checkbox__box" aria-hidden="true" />
                            <span className="cyber-checkbox__label">Private /tmp volume</span>
                        </label>
                        <p id="htp-private-tmp-hint" className="htp-text-muted">
                            Mount a private Docker-managed volume at /tmp, preserving image contents and explicit
                            TMPDIR. Allows agent file tools to use /tmp when temporary access is enabled. Files survive
                            container stops but are removed when the sandbox is destroyed. Cannot be combined with /tmp
                            or /proc bind mounts.
                        </p>
                        <BindMountFields mounts={draft.mounts} onChange={(mounts) => update({ mounts })} />
                        <ResourceLimitFields limits={draft} onChange={update} />
                        <div className="htp-sandbox-actions">
                            <button type="submit" className="cyber-btn cyber-btn--filled">
                                {editing ? 'Save profile' : 'Create profile'}
                            </button>
                            {editing && (
                                <button
                                    type="button"
                                    className="cyber-btn cyber-btn--magenta"
                                    disabled={assigned}
                                    onClick={() => {
                                        void save(
                                            'profile',
                                            { profiles: profiles.filter(({ id }) => id !== draft.id), assignments },
                                            'Profile deleted.',
                                        ).then((removed) => {
                                            if (removed) {
                                                choose();
                                            }
                                        });
                                    }}
                                >
                                    Delete profile
                                </button>
                            )}
                        </div>
                        {assigned && <p className="htp-text-muted">Unassign this profile before deleting it.</p>}
                    </fieldset>
                </form>
                {feedback('profile')}
            </section>
            <section className="htp-sandbox-card" aria-label="Workspace assignment">
                <h3 className="htp-settings__title">Workspace assignment</h3>
                <p className="htp-text-muted">Choose where agent shell commands run for an individual workspace.</p>
                {workspace ? (
                    <fieldset className="htp-sandbox-fields" disabled={saving !== undefined}>
                        <label>
                            Workspace
                            <select
                                className="cyber-select cyber-select--sm"
                                value={workspace}
                                onChange={(event) => {
                                    selectWorkspace(event.target.value);
                                    setStatus(undefined);
                                }}
                            >
                                {paths.map((path) => (
                                    <option key={path} value={path}>
                                        {path}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <p className="htp-sandbox-path htp-text-muted">{workspace}</p>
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
                {feedback('assignment')}
                {assignments.length > 0 ? (
                    <div className="cyber-table-wrapper htp-sandbox-assignments">
                        <table className="cyber-table cyber-table--stacked" aria-label="Current sandbox assignments">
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
                                        <td data-label="Sandbox profile">
                                            {profiles.find(({ id }) => id === profileId)?.name ?? profileId}
                                        </td>
                                        <td data-label="Actions">
                                            <button
                                                type="button"
                                                className="cyber-btn cyber-btn--sm"
                                                aria-label={`Unassign sandbox for ${workspacePath}`}
                                                disabled={saving !== undefined}
                                                onClick={() => assign(workspacePath, '', `row:${workspacePath}`)}
                                            >
                                                Unassign
                                            </button>
                                            {feedback(`row:${workspacePath}`)}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                ) : (
                    <p className="htp-text-muted">No workspaces are assigned a sandbox.</p>
                )}
            </section>
        </div>
    );
}
