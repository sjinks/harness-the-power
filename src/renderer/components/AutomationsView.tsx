import { type SubmitEvent, useState } from 'react';
import type { ScheduleInfo } from '../../shared/protocol';
import { workspaceName } from '../state/app';
import type { AppController } from '../state/controller';
import { useStore } from '../state/store';
import { relativeTime } from '../lib/format';
import { ModelPicker } from './pickers';
import { Alert, Icon, IconButton } from './ui';

/** Schedules people usually want. Anything else can be typed as a cron expression. */
const CRON_PRESETS: { label: string; cron: string }[] = [
    { label: 'Every hour', cron: '0 * * * *' },
    { label: 'Every day', cron: '0 9 * * *' },
    { label: 'Weekdays', cron: '0 9 * * 1-5' },
    { label: 'Every Monday', cron: '0 9 * * 1' },
];

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const STATUS: Record<ScheduleInfo['status'], { label: string; tone: string }> = {
    active: { label: 'Active', tone: 'cyber-badge--green' },
    paused: { label: 'Paused', tone: 'cyber-badge--yellow' },
    completed: { label: 'Finished', tone: 'cyber-badge--chrome' },
};

/** Describes when an automation runs, in words for the common schedules and as written for the rest. */
export function describeSchedule(automation: ScheduleInfo): string {
    if (!automation.cron) {
        return automation.status === 'completed' ? 'Ran once' : 'Runs once';
    }
    const [minute = '', hour = '', , , day = '*'] = automation.cron.split(/\s+/u);
    const time = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`;
    const every = (unit: string, step: string): string => (step === '1' ? `Every ${unit}` : `Every ${step} ${unit}s`);
    if (/^\*\/\d+$/u.test(minute) && hour === '*') {
        return every('minute', minute.slice(2));
    }
    if (minute === '0' && hour === '*') {
        return 'Every hour';
    }
    if (/^\*\/\d+$/u.test(hour) && day === '*') {
        return every('hour', hour.slice(2));
    }
    if (!hour.includes('*') && day === '*') {
        return `Every day at ${time}`;
    }
    if (!hour.includes('*') && day === '1-5') {
        return `Weekdays at ${time}`;
    }
    const weekday = /^\d$/u.test(day) ? WEEKDAYS[Number(day)] : undefined;
    return weekday && !hour.includes('*') ? `${weekday}s at ${time}` : `Cron ${automation.cron}`;
}

function AutomationRow({
    app,
    automation,
}: {
    readonly app: AppController;
    readonly automation: ScheduleInfo;
}): React.ReactNode {
    const state = useStore(app.store);
    const [confirming, setConfirming] = useState(false);
    const workspace = state.workspaces.find((candidate) => candidate.path === automation.workspacePath);
    const status = STATUS[automation.status];
    const act = (action: 'pause' | 'resume' | 'run' | 'delete'): void => {
        setConfirming(false);
        void app.automationAction(automation.id, action);
    };
    return (
        <li className="htp-automations__item cyber-card">
            <div className="htp-automations__head">
                <Icon name="calendar" size={16} />
                <span className="htp-automations__name" title={automation.name}>
                    {automation.name}
                </span>
                <span className={`cyber-badge cyber-badge--sm ${status.tone}`}>{status.label}</span>
                <span className="htp-text-muted htp-truncate">{describeSchedule(automation)}</span>
            </div>
            <p className="htp-automations__prompt">{automation.prompt}</p>
            <div className="htp-automations__meta">
                <span title={automation.workspacePath}>
                    {workspace ? workspaceName(workspace.name) : 'No workspace'}
                </span>
                {automation.lastRunAt && <span>Last run {relativeTime(automation.lastRunAt)}</span>}
                {automation.status === 'active' && automation.nextRunAt && (
                    <span>Next run {relativeTime(automation.nextRunAt)}</span>
                )}
            </div>
            <div className="htp-automations__actions">
                {automation.threadId && (
                    <button
                        type="button"
                        className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                        onClick={() => {
                            void app.openAutomationSession(automation);
                        }}
                    >
                        <Icon name="message" size={14} /> Open session
                    </button>
                )}
                <button
                    type="button"
                    className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                    onClick={() => act('run')}
                    title="Post the prompt into the session now"
                >
                    <Icon name="play" size={14} /> Run now
                </button>
                {automation.status !== 'completed' && (
                    <button
                        type="button"
                        className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                        onClick={() => act(automation.status === 'active' ? 'pause' : 'resume')}
                    >
                        <Icon name={automation.status === 'active' ? 'pause' : 'play'} size={14} />{' '}
                        {automation.status === 'active' ? 'Pause' : 'Resume'}
                    </button>
                )}
                {confirming ? (
                    <button
                        type="button"
                        className="cyber-btn cyber-btn--sm cyber-btn--magenta"
                        onClick={() => act('delete')}
                        onBlur={() => setConfirming(false)}
                    >
                        <Icon name="delete" size={14} /> Delete it
                    </button>
                ) : (
                    <IconButton icon="delete" label="Delete automation" onClick={() => setConfirming(true)} />
                )}
            </div>
        </li>
    );
}

function NewAutomationForm({
    app,
    onDone,
}: {
    readonly app: AppController;
    readonly onDone: () => void;
}): React.ReactNode {
    const state = useStore(app.store);
    const [name, setName] = useState('');
    const [prompt, setPrompt] = useState('');
    const [workspacePath, setWorkspacePath] = useState(state.draft.workspacePath ?? '');
    const [modelId, setModelId] = useState<string | undefined>(undefined);
    const [repeat, setRepeat] = useState<'cron' | 'once'>('cron');
    const [cron, setCron] = useState(CRON_PRESETS[0].cron);
    const [runAt, setRunAt] = useState('');
    // Whether the chosen time was already over when it was chosen. The clock is read in handlers, never while rendering.
    const [runAtPassed, setRunAtPassed] = useState(false);
    const isPreset = CRON_PRESETS.some((preset) => preset.cron === cron);
    const ready =
        name.trim() !== '' &&
        prompt.trim() !== '' &&
        (repeat === 'cron' ? cron.trim() !== '' : runAt !== '' && !runAtPassed);

    const submit = async (event: SubmitEvent<HTMLFormElement>): Promise<void> => {
        event.preventDefault();
        if (!ready) {
            return;
        }
        // Time passes while the form is open, so the moment is checked again here.
        const runAtTime = new Date(runAt).getTime();
        if (repeat === 'once' && runAtTime <= Date.now()) {
            setRunAtPassed(true);
            app.toast(
                'warning',
                'That time is already over',
                'Choose a moment in the future for a one-off automation.',
            );
            return;
        }
        const created = await app.createAutomation({
            name: name.trim(),
            prompt: prompt.trim(),
            workspacePath: workspacePath === '' ? undefined : workspacePath,
            modelId,
            ...(repeat === 'cron' ? { cron: cron.trim() } : { runAt: new Date(runAtTime).toISOString() }),
        });
        if (created) {
            setName('');
            setPrompt('');
            onDone();
        }
    };

    return (
        <form
            className="htp-automations__form cyber-card"
            onSubmit={(event) => {
                void submit(event);
            }}
        >
            <h3 className="htp-automations__form-title">New automation</h3>
            <label className="htp-automations__field">
                <span>Name</span>
                <input
                    className="cyber-input"
                    value={name}
                    maxLength={80}
                    placeholder="Morning summary"
                    onChange={(event) => setName(event.target.value)}
                    autoFocus
                />
            </label>
            <label className="htp-automations__field">
                <span>Prompt</span>
                <textarea
                    className="cyber-input"
                    rows={4}
                    value={prompt}
                    placeholder="What should the agent do on each run?"
                    onChange={(event) => setPrompt(event.target.value)}
                />
            </label>
            <div className="htp-automations__grid">
                <label className="htp-automations__field">
                    <span>Workspace</span>
                    <select
                        className="cyber-input"
                        value={workspacePath}
                        onChange={(event) => setWorkspacePath(event.target.value)}
                    >
                        <option value="">None</option>
                        {state.workspaces.map((workspace) => (
                            <option key={workspace.path} value={workspace.path}>
                                {workspace.name}
                            </option>
                        ))}
                    </select>
                </label>
                <div className="htp-automations__field">
                    <span>Model</span>
                    <ModelPicker
                        models={state.models}
                        value={modelId}
                        defaultModelId={state.defaultModelId}
                        onSelect={(id: string) => setModelId(id)}
                    />
                </div>
            </div>
            <fieldset className="htp-automations__field htp-automations__when">
                <legend>When</legend>
                <div className="cyber-tabs cyber-tabs--pills htp-pills" role="tablist">
                    {(
                        [
                            ['cron', 'On a schedule'],
                            ['once', 'Once'],
                        ] as const
                    ).map(([id, label]) => (
                        <button
                            key={id}
                            type="button"
                            role="tab"
                            aria-selected={repeat === id}
                            className={`cyber-tab cyber-tab--sm htp-pill ${repeat === id ? 'htp-pill--active' : ''}`}
                            onClick={() => setRepeat(id)}
                        >
                            {label}
                        </button>
                    ))}
                </div>
                {repeat === 'cron' ? (
                    <>
                        <div className="cyber-tabs cyber-tabs--pills htp-pills" role="tablist" aria-label="Schedule">
                            {[...CRON_PRESETS, { label: 'Custom', cron: '' }].map((preset) => {
                                let activeClass: boolean | string;
                                if (preset.label === 'Custom') {
                                    activeClass = !isPreset;
                                } else {
                                    activeClass = preset.cron === cron ? 'htp-pill--active' : '';
                                }
                                return (
                                    <button
                                        key={preset.label}
                                        type="button"
                                        role="tab"
                                        aria-selected={preset.label === 'Custom' ? !isPreset : preset.cron === cron}
                                        className={`cyber-tab cyber-tab--sm htp-pill ${activeClass}`}
                                        onClick={() => setCron(preset.cron)}
                                    >
                                        {preset.label}
                                    </button>
                                );
                            })}
                        </div>
                        <input
                            className="cyber-input htp-font-mono"
                            value={cron}
                            placeholder="minute hour day month weekday"
                            aria-label="Cron expression"
                            onChange={(event) => setCron(event.target.value)}
                        />
                    </>
                ) : (
                    <input
                        className="cyber-input"
                        type="datetime-local"
                        value={runAt}
                        onChange={(event) => {
                            setRunAt(event.target.value);
                            setRunAtPassed(
                                event.target.value !== '' && new Date(event.target.value).getTime() <= Date.now(),
                            );
                        }}
                    />
                )}
            </fieldset>
            <div className="htp-automations__actions">
                <button type="submit" className="cyber-btn cyber-btn--sm cyber-btn--filled" disabled={!ready}>
                    <Icon name="plus" size={14} /> Create
                </button>
                <button type="button" className="cyber-btn cyber-btn--sm cyber-btn--ghost" onClick={onDone}>
                    Cancel
                </button>
            </div>
        </form>
    );
}

/** Automations: prompts that run on a schedule, each posting into a session of its own. */
export function AutomationsView({ app }: { readonly app: AppController }): React.ReactNode {
    const state = useStore(app.store);
    const [creating, setCreating] = useState(false);
    return (
        <div className="htp-view htp-automations">
            <header className="htp-view__header">
                <h2 className="htp-view__title">Automations</h2>
                <span className="htp-grow" />
                <button
                    type="button"
                    className="cyber-btn cyber-btn--sm cyber-btn--filled"
                    onClick={() => setCreating(true)}
                    disabled={creating}
                >
                    <Icon name="plus" size={14} /> New automation
                </button>
            </header>
            <p className="htp-view__intro">
                A prompt that runs on a schedule. Each run is a turn of the agent, posted into a session of its own.
            </p>
            <div className="htp-view__body">
                {creating && <NewAutomationForm app={app} onDone={() => setCreating(false)} />}
                {state.automations.length > 0 ? (
                    <ul className="htp-automations__list">
                        {state.automations.map((automation) => (
                            <AutomationRow key={automation.id} app={app} automation={automation} />
                        ))}
                    </ul>
                ) : (
                    !creating && (
                        <div className="htp-empty">
                            <Icon name="calendar" size={28} />
                            <p>No automations yet.</p>
                            <button
                                type="button"
                                className="cyber-btn cyber-btn--sm cyber-btn--ghost"
                                onClick={() => setCreating(true)}
                            >
                                <Icon name="plus" size={14} /> Create the first one
                            </button>
                        </div>
                    )
                )}
                <Alert tone="info" title="Automations fire only while the app is running">
                    Schedules are checked by this app's runtime. An occurrence missed while it is closed is not
                    replayed, and each run starts only once its session has finished the previous one.
                </Alert>
            </div>
        </div>
    );
}
