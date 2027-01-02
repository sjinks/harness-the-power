import { type SubmitEvent, useRef, useState } from 'react';
import type { ModelRouterDefinition } from '../../shared/model-router';
import { type ModelRouterDocument, modelRouterDocumentSchema } from '../../shared/model-router-schema';
import type { AppController } from '../state/controller';
import { Spinner } from './ui';

export function routerDocument(router: ModelRouterDefinition): ModelRouterDocument {
    return {
        version: 1,
        'display-name': router.displayName,
        description: router.description,
        switching: router.switching,
        guidance: router.guidance,
        routes: router.routes.map(({ models, ...properties }) => ({ ...properties, model: models })),
    };
}

function formText(data: FormData, name: string): string {
    const value = data.get(name);

    return typeof value === 'string' ? value.trim() : '';
}

/** Route IDs identify form controls, while their array order defines model-routing fallback order. */
export function routerDocumentFromForm(data: FormData, routeIds: number[]): unknown {
    const text = (name: string): string => formText(data, name);
    const optional = (name: string): string | undefined => text(name) || undefined;
    const lines = (name: string): string[] =>
        text(name)
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean);

    function examples(name: string): unknown {
        if (!text(name)) {
            return undefined;
        }

        try {
            return JSON.parse(text(name));
        } catch {
            return text(name);
        }
    }

    let switching: string | boolean = text('switching');

    if (switching === 'true' || switching === 'false') {
        switching = switching === 'true';
    }

    return {
        version: 1,
        'display-name': text('display-name'),
        description: optional('description'),
        switching,
        guidance: optional('guidance'),
        routes: routeIds.map((id) => ({
            name: text(`route-${id}-name`),
            model: lines(`route-${id}-models`),
            effort: optional(`route-${id}-effort`),
            when: optional(`route-${id}-when`),
            examples: examples(`route-${id}-examples`),
            guidance: optional(`route-${id}-guidance`),
        })),
    };
}

function Field({
    label,
    name,
    value,
    multiline = false,
    required = false,
}: {
    readonly label: string;
    readonly name: string;
    readonly value?: string;
    readonly multiline?: boolean;
    readonly required?: boolean;
}): React.ReactNode {
    return (
        <label className="htp-stack">
            <span>{label}</span>
            {multiline ? (
                <textarea className="cyber-textarea" name={name} defaultValue={value} required={required} rows={3} />
            ) : (
                <input className="cyber-input" name={name} defaultValue={value} required={required} />
            )}
        </label>
    );
}

export function ModelRouterEditor({
    app,
    router,
    onSaved,
    onCancel,
}: {
    readonly app: AppController;
    readonly router: ModelRouterDefinition | null;
    readonly onSaved: (path: string) => void;
    readonly onCancel: () => void;
}): React.ReactNode {
    const [routeIds, setRouteIds] = useState(() => (router ? router.routes.map((_, index) => index) : [0]));
    const nextRouteId = useRef(routeIds.length);
    const [saving, setSaving] = useState(false);
    const [issues, setIssues] = useState<string[]>([]);
    const initial = router ? routerDocument(router) : undefined;

    function moveRoute(index: number, direction: number): void {
        setRouteIds((current) => {
            const moved = [...current];
            [moved[index], moved[index + direction]] = [moved[index + direction], moved[index]];

            return moved;
        });
    }

    async function save(event: SubmitEvent<HTMLFormElement>): Promise<void> {
        event.preventDefault();

        if (saving) {
            return;
        }

        const data = new FormData(event.currentTarget);
        const parsed = modelRouterDocumentSchema.safeParse(routerDocumentFromForm(data, routeIds));

        if (!parsed.success) {
            setIssues(parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`));

            return;
        }

        setSaving(true);
        setIssues([]);

        try {
            const saved = await app.api.saveModelRouter({
                ...(router ? { path: router.path, expected: initial } : { name: formText(data, 'filename') }),
                document: parsed.data,
            });

            onSaved(saved.path);
        } catch (error) {
            setIssues([error instanceof Error ? error.message : String(error)]);
        } finally {
            setSaving(false);
        }
    }

    return (
        <form
            className="htp-router-editor htp-stack"
            aria-label="Model router editor"
            aria-busy={saving}
            onSubmit={(event) => {
                void save(event);
            }}
        >
            <h3>{router ? `Edit ${router.displayName}` : 'New model router'}</h3>
            <p className="htp-text-muted">
                Sessions retain their selected definition. Changes affect new router selections only. The first eligible
                route is the initial fallback; models are tried in the listed order. Saving rewrites YAML formatting and
                comments. Use the file link for raw editing.
            </p>
            <fieldset disabled={saving} className="htp-router-editor__fields htp-stack">
                {!router && (
                    <>
                        <Field
                            label="Filename (lowercase letters, digits, underscores or hyphens)"
                            name="filename"
                            required
                        />
                        <p className="htp-text-muted">Saved as ~/.agents/model-routers/NAME.model-router.yaml</p>
                    </>
                )}
                {router && (
                    <p>
                        <code>{router.relativePath}</code>
                    </p>
                )}
                <Field label="Display name" name="display-name" value={initial?.['display-name']} required />
                <Field label="Description" name="description" value={initial?.description} multiline />
                <Field label="Classifier guidance" name="guidance" value={initial?.guidance} multiline />
                <label className="htp-stack">
                    <span>Switching</span>
                    <select
                        className="cyber-select"
                        name="switching"
                        defaultValue={String(initial?.switching ?? false)}
                    >
                        <option value="false">Fixed after first request (false)</option>
                        <option value="true">Automatic between user turns (true)</option>
                        <option value="fixed">Fixed (legacy)</option>
                        <option value="first-turn">First turn (legacy)</option>
                        <option value="auto">Automatic (legacy)</option>
                        <option value="mid-turn">Mid-turn (reserved; fixed)</option>
                    </select>
                </label>
                <p className="htp-text-muted">
                    Automatic routing sends bounded excerpts of previous user requests and route labels to the
                    classifier. It never changes the route during a running turn.
                </p>
                {routeIds.map((id, index) => {
                    const route = initial?.routes[id];
                    const modelIds = route?.model;
                    const models = typeof modelIds === 'string' ? modelIds : modelIds?.join('\n');

                    return (
                        <fieldset key={id} className="htp-router-editor__route htp-stack">
                            <legend>Route {index + 1}</legend>
                            <Field label="Route name" name={`route-${id}-name`} value={route?.name} required />
                            <Field
                                label="Models (one exact provider/model ID per line, in preference order)"
                                name={`route-${id}-models`}
                                value={models}
                                multiline
                                required
                            />
                            <Field
                                label="Reasoning effort (blank for provider default)"
                                name={`route-${id}-effort`}
                                value={route?.effort}
                            />
                            <Field
                                label="When to use this route"
                                name={`route-${id}-when`}
                                value={route?.when}
                                multiline
                                required={routeIds.length > 1}
                            />
                            <Field
                                label="Examples (JSON array of strings; blank for none)"
                                name={`route-${id}-examples`}
                                value={
                                    route?.examples === undefined ? undefined : JSON.stringify(route.examples, null, 2)
                                }
                                multiline
                            />
                            <Field
                                label="Agent guidance"
                                name={`route-${id}-guidance`}
                                value={route?.guidance}
                                multiline
                            />
                            <div className="htp-row htp-row--wrap">
                                <button
                                    type="button"
                                    className="cyber-btn cyber-btn--sm"
                                    disabled={index === 0}
                                    onClick={() => moveRoute(index, -1)}
                                >
                                    Move route up
                                </button>
                                <button
                                    type="button"
                                    className="cyber-btn cyber-btn--sm"
                                    disabled={index === routeIds.length - 1}
                                    onClick={() => moveRoute(index, 1)}
                                >
                                    Move route down
                                </button>
                                <button
                                    type="button"
                                    className="cyber-btn cyber-btn--sm"
                                    disabled={routeIds.length === 1}
                                    onClick={() =>
                                        setRouteIds((current) => current.filter((routeId) => routeId !== id))
                                    }
                                >
                                    Remove route
                                </button>
                            </div>
                        </fieldset>
                    );
                })}
                <button
                    type="button"
                    className="cyber-btn cyber-btn--sm"
                    disabled={routeIds.length >= 10}
                    onClick={() => {
                        const id = nextRouteId.current++;
                        setRouteIds((current) => [...current, id]);
                    }}
                >
                    Add route
                </button>
            </fieldset>
            {issues.length > 0 && (
                <div role="alert">
                    <ul>
                        {issues.map((issue, index) => (
                            <li key={`${index}:${issue}`}>{issue}</li>
                        ))}
                    </ul>
                </div>
            )}
            <div className="htp-row htp-row--wrap">
                <button type="submit" className="cyber-btn" disabled={saving}>
                    {saving ? (
                        <>
                            <Spinner /> Saving router…
                        </>
                    ) : (
                        'Save router'
                    )}
                </button>
                <button type="button" className="cyber-btn cyber-btn--ghost" disabled={saving} onClick={onCancel}>
                    Cancel
                </button>
            </div>
        </form>
    );
}
