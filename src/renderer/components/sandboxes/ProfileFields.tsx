import type { ReactNode } from 'react';
import type { DockerSandboxProfile } from '../../../shared/docker-sandboxes';

type Mount = DockerSandboxProfile['mounts'][number];
type Limits = Pick<DockerSandboxProfile, 'memoryMiB' | 'cpus' | 'pidsLimit'>;

export function BindMountFields({
    mounts,
    onChange,
}: {
    readonly mounts: readonly Mount[];
    readonly onChange: (mounts: Mount[]) => void;
}): ReactNode {
    return (
        <fieldset className="htp-sandbox-group">
            <legend>Bind mounts</legend>
            {mounts.length === 0 && <p className="htp-text-muted">No additional host directories mounted.</p>}
            {mounts.map((mount, index) => {
                const update = (patch: Partial<Mount>) =>
                    onChange(mounts.map((item, position) => (position === index ? { ...item, ...patch } : item)));

                return (
                    <div className="htp-sandbox-mount" key={index}>
                        <label>
                            Host path
                            <input
                                className="cyber-input cyber-input--sm"
                                required
                                value={mount.source}
                                onChange={(event) => update({ source: event.target.value })}
                            />
                        </label>
                        <label>
                            Container path
                            <input
                                className="cyber-input cyber-input--sm"
                                required
                                placeholder="/data"
                                value={mount.target}
                                onChange={(event) => update({ target: event.target.value })}
                            />
                        </label>
                        <div className="htp-sandbox-actions htp-sandbox-mount__actions">
                            <label className="cyber-checkbox">
                                <input
                                    type="checkbox"
                                    checked={mount.readOnly}
                                    onChange={(event) => update({ readOnly: event.target.checked })}
                                />
                                <span className="cyber-checkbox__box" aria-hidden="true" />
                                <span className="cyber-checkbox__label">Read-only</span>
                            </label>
                            <button
                                type="button"
                                className="cyber-btn cyber-btn--sm cyber-btn--magenta"
                                onClick={() => onChange(mounts.filter((_, position) => position !== index))}
                            >
                                Remove mount
                            </button>
                        </div>
                    </div>
                );
            })}
            <div>
                <button
                    type="button"
                    className="cyber-btn cyber-btn--sm"
                    onClick={() => onChange([...mounts, { source: '', target: '', readOnly: true }])}
                >
                    Add mount
                </button>
            </div>
        </fieldset>
    );
}

const RESOURCE_LIMITS = [
    ['memoryMiB', 'Memory (MiB)', 6, 1],
    ['cpus', 'CPUs', 0.01, 0.01],
    ['pidsLimit', 'Process limit', 1, 1],
] as const;

export function ResourceLimitFields({
    limits,
    onChange,
}: {
    readonly limits: Limits;
    readonly onChange: (patch: Partial<Limits>) => void;
}): ReactNode {
    return (
        <fieldset className="htp-sandbox-group">
            <legend>Resource limits</legend>
            <p className="htp-text-muted">Leave fields blank to use Docker defaults.</p>
            <div className="htp-sandbox-limits">
                {RESOURCE_LIMITS.map(([field, label, min, step]) => (
                    <label key={field}>
                        {label}
                        <input
                            className="cyber-input cyber-input--sm"
                            type="number"
                            min={min}
                            step={step}
                            placeholder="Default"
                            value={limits[field] ?? ''}
                            onChange={(event) =>
                                onChange({
                                    [field]: event.target.value === '' ? undefined : event.target.valueAsNumber,
                                })
                            }
                        />
                    </label>
                ))}
            </div>
        </fieldset>
    );
}
