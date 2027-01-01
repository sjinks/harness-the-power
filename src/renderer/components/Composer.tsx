import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { withFileContext } from '../../shared/file-context';
import {
    beginComposerSubmission,
    contextScope,
    finishComposerSubmission,
    setContextDraft,
    setPromptDraft,
    setToolDraft,
} from '../lib/file-context';
import { ComposerFileContext } from './ComposerFileContext';
import { ComposerTools } from './ComposerTools';
import { CHATGPT_USAGE_URL } from '../../shared/chatgpt';
import { supportsDaybreakBlue } from '../../shared/daybreak';
import type { ModeInfo, PermissionPreset, SkillInfo } from '../../shared/protocol';
import type { ModelSelection } from '../../shared/model-router';
import type { SessionConnection, SessionViewState } from '../hooks/useSession';
import { SESSION_COMMANDS, runGoalCommand, runSessionCommand } from '../lib/session-commands';
import { type AppState, workspaceHome, workspaceName } from '../state/app';
import type { AppController } from '../state/controller';
import { useStore } from '../state/store';
import { ModePicker, ModelPicker, PermissionPicker, ReasoningPicker, effortLabel, modeIcon } from './pickers';
import { Dropdown, DropdownDivider, DropdownHeader, DropdownItem, Icon, Spinner } from './ui';

interface ComposerProps {
    readonly app: AppController;
    /** Present for an existing session; absent on the welcome screen, where the first message creates one. */
    readonly session?: { connection: SessionConnection; view: SessionViewState };
    readonly placeholder: string;
    readonly autoFocus?: boolean;
}

interface SlashCommand {
    id: string;
    label: string;
    detail: string;
    icon: string;
    /** Replaces the text when the command is chosen. */
    apply: (text: string) => string;
}

/** Permission presets as the session API expects them: a policy per tool category. */
const PRESET_POLICIES: Record<PermissionPreset, Record<string, 'allow' | 'ask'>> = {
    manual: { read: 'allow', edit: 'allow', other: 'allow', execute: 'ask', mcp: 'ask' },
    'allow-all': { read: 'allow', edit: 'allow', other: 'allow', execute: 'allow', mcp: 'allow' },
};

async function applyPreset(app: AppController, connection: SessionConnection, preset: PermissionPreset): Promise<void> {
    const { threadId } = connection;
    let interrupted = app.state.sessionActions.has(threadId);
    // Latch even a session action that starts and finishes while a policy write is in flight.
    const unsubscribe = app.store.subscribe(() => {
        interrupted ||= app.state.sessionActions.has(threadId);
    });

    try {
        for (const [category, policy] of Object.entries(PRESET_POLICIES[preset])) {
            if (interrupted) {
                app.fail(
                    new Error('A session action interrupted the preset. Some permissions were not updated.'),
                    'Changing permissions',
                );

                return;
            }

            try {
                await connection.setPermissionPolicy({ category }, policy);
            } catch (error) {
                app.fail(error, 'Changing permissions');
            }
        }
    } finally {
        unsubscribe();
    }
}

function presetOf(view: SessionViewState): PermissionPreset {
    const categories = view.permissions.categories ?? {};

    return categories.execute === 'allow' && categories.mcp === 'allow' ? 'allow-all' : 'manual';
}

function buildCommands(
    modes: AppState['modes'],
    skills: SkillInfo[],
    selectMode: (modeId: string) => void,
): SlashCommand[] {
    return [
        ...skills.map((skill) => ({
            id: `/${skill.name}`,
            label: `/${skill.name}`,
            detail: skill.description,
            icon: 'zap',
            apply: () => `/${skill.name} `,
        })),
        ...modes
            .filter((mode) => mode.id !== 'build')
            .map((mode) => ({
                id: `/${mode.id}`,
                label: `/${mode.id}`,
                detail: `Switch to ${mode.name}: ${mode.description}`,
                icon: modeIcon(mode.id, mode.kind),
                apply: () => {
                    selectMode(mode.id);

                    return '';
                },
            })),
    ];
}

/** Turns `/skill-name request` into an explicit request to use that skill, as Copilot's slash invocation does. */
function expandSlash(text: string, skills: SkillInfo[]): string {
    // The name, then everything else, which is trimmed below. The two character classes do not overlap, so nothing backtracks.
    const match = /^\/([a-z0-9_-]+)([^a-z0-9_-][\s\S]*)?$/u.exec(text);

    if (!match) {
        return text;
    }

    const skill = skills.find((candidate) => candidate.name === match[1]);

    if (!skill) {
        return text;
    }

    const request = (match.at(2) ?? '').trim();

    return [
        `Use the \`${skill.name}\` skill for this request: load it with the \`skill\` tool and follow its instructions.`,
        request,
    ]
        .filter(Boolean)
        .join('\n\n');
}

const MAX_HEIGHT = 360;

/** The prompt box. Its controls target the open session, or the options for the next one on the welcome screen. */
export function Composer({ app, session, placeholder, autoFocus }: ComposerProps): React.ReactNode {
    const state = useStore(app.store);
    const draft = state.draft;
    const workspacePath = session ? session.connection.workspacePath : draft.workspacePath;
    const scope = contextScope(workspacePath, session?.connection.threadId);
    const contextSnapshot = state.contextDrafts.get(scope);
    const disabledTools = state.toolDrafts.get(scope);
    const collectingContext = state.contextCollections.has(scope);
    const submitting = state.composerSubmissions.has(scope);
    const selection = session ? session.view.routing.selection : draft.selection;
    const routerId = selection?.kind === 'router' ? selection.routerId : undefined;
    const routingDecision = session?.view.routing.decision;
    const modelId = session
        ? session.view.modelId
        : (draft.modelId ?? state.modes.find((mode) => mode.id === draft.modeId)?.modelId ?? state.defaultModelId);
    const activeModel = state.models.find((model) => model.id === modelId && model.hasApiKey);
    const text = state.promptDrafts.get(scope) ?? '';
    const setText = (update: string | ((current: string) => string)): void => setPromptDraft(app, scope, update);
    const [highlight, setHighlight] = useState(0);
    const [dismissed, setDismissed] = useState(false);
    const [savingReasoning, setSavingReasoning] = useState(false);
    const [savingSelection, setSavingSelection] = useState(false);
    const [savingSandbox, setSavingSandbox] = useState(false);
    const textarea = useRef<HTMLTextAreaElement>(null);
    const running = session?.view.running === true || session?.view.submitting === true;
    const threadId = session?.connection.threadId;
    const sessionActionPending = threadId !== undefined && state.sessionActions.has(threadId);
    const isSessionActionPending = useCallback(
        () => threadId !== undefined && app.state.sessionActions.has(threadId),
        [app, threadId],
    );
    const pickerDisabled =
        sessionActionPending ||
        submitting ||
        savingReasoning ||
        savingSelection ||
        savingSandbox ||
        running ||
        session?.view.status === 'connecting';
    const commandProgress = threadId && state.commandProgress.get(threadId);
    const submitDisabled =
        sessionActionPending ||
        !!commandProgress ||
        submitting ||
        !text.trim() ||
        collectingContext ||
        savingReasoning ||
        savingSelection ||
        savingSandbox ||
        (session?.view.submitting ?? false) ||
        session?.view.status === 'connecting';

    useEffect(() => {
        const element = textarea.current;

        if (!element) {
            return;
        }

        element.style.height = '0px';
        element.style.height = `${Math.min(element.scrollHeight, MAX_HEIGHT)}px`;
    }, [text]);

    const skills = useMemo(
        () =>
            (state.customizations?.skills ?? []).filter(
                (skill) => skill.userInvocable && !skill.error && !skill.shadowed && !skill.disabledByUser,
            ),
        [state.customizations],
    );
    const slash = dismissed ? null : /^\/([a-zA-Z0-9:_-]*)$/u.exec(text);
    const query = slash?.[1].toLowerCase() ?? '';

    const selectMode = (modeId: string): void => {
        if (pickerDisabled || isSessionActionPending()) {
            return;
        }

        if (session) {
            const modelId = state.modes.find((mode) => mode.id === modeId)?.modelId;
            session.connection
                .switchMode(modeId, modelId)
                .catch((error: unknown) => app.fail(error, 'Switching the agent'));
        } else {
            app.updateDraft({ modeId });
        }
    };
    const commands = buildCommands(state.modes, skills, selectMode);
    const actionCommands = SESSION_COMMANDS.filter(
        ({ id }) => id !== '/daybreak' || (!routerId && supportsDaybreakBlue(modelId)),
    ).map((command) => ({
        ...command,
        label: command.id,
        detail: session || command.id === '/goal' ? command.detail : 'Open a conversation first',
        apply: () => command.id,
    }));
    const matches =
        slash && !sessionActionPending
            ? [
                  ...actionCommands,
                  ...commands.filter(({ id }) => !SESSION_COMMANDS.some((command) => command.id === id)),
              ]
                  .filter((command) => command.id.toLowerCase().includes(query))
                  .slice(0, 12)
            : [];

    const submit = async (steer = false, input = text): Promise<void> => {
        const raw = input.trim();

        if (
            !raw ||
            isSessionActionPending() ||
            app.state.contextCollections.has(scope) ||
            app.state.composerSubmissions.has(scope) ||
            savingReasoning ||
            savingSelection ||
            savingSandbox ||
            session?.view.submitting ||
            (threadId && app.state.commandProgress.has(threadId)) ||
            session?.view.status === 'connecting' ||
            (steer && session?.view.status !== 'live')
        ) {
            return;
        }

        const [name] = raw.split(/\s/u, 1);
        const command = SESSION_COMMANDS.find(({ id }) => id === name.toLowerCase());

        if (command) {
            if (routerId && command.id === '/daybreak') {
                app.toast('info', 'Select a concrete model before changing Daybreak Blue.');

                return;
            }

            const args = raw.slice(name.length).trim();

            if (!session && command.id === '/goal') {
                setText('');
                setDismissed(false);

                try {
                    await runGoalCommand(app, undefined, args);
                } catch (error) {
                    setText((current) => current || raw);
                    app.fail(error, 'Running /goal');
                }

                return;
            }

            if (
                !session ||
                !threadId ||
                (running &&
                    command.id !== '/goal' &&
                    command.id !== '/context' &&
                    !(command.id === '/export' && args.toLowerCase() === 'debug')) ||
                (args && command.id !== '/export' && command.id !== '/goal' && command.id !== '/context')
            ) {
                let detail;

                if (!session || !threadId) {
                    detail = 'Open a conversation first.';
                } else if (running) {
                    detail = 'Wait for the current turn to finish.';
                } else {
                    detail = `${command.id} takes no arguments.`;
                }

                app.toast('info', detail);

                return;
            }

            setText('');
            setDismissed(false);

            try {
                await runSessionCommand(app, session.connection, command.id, args);
            } catch (error) {
                setText((current) => current || raw);
                app.fail(error, `Running ${command.id}`);
            }

            return;
        }

        if (!routerId && contextSnapshot?.images?.length && activeModel?.inputModalities?.includes('image') === false) {
            app.toast('info', 'This model is configured for text input only.');

            return;
        }

        const content = withFileContext(expandSlash(raw, skills), contextSnapshot);
        const request = beginComposerSubmission(app, scope);

        if (!request) {
            return;
        }

        if (session) {
            setText('');
        }

        setDismissed(false);

        try {
            if (session) {
                if (steer) {
                    await session.connection.steer(content, disabledTools, contextSnapshot?.images);
                } else if (session.view.running) {
                    await session.connection.followUp(content, disabledTools, contextSnapshot?.images);
                } else {
                    await session.connection.send(
                        content,
                        undefined,
                        undefined,
                        undefined,
                        disabledTools,
                        contextSnapshot?.images,
                    );
                }
            } else {
                await app.newSession({ workspacePath }, content, {
                    text: input,
                    context: contextSnapshot,
                    disabledTools,
                });

                // Ownership moves to the new session; its opening request clears the draft on success.
                return;
            }

            // Do not erase a newer selection added while the request was starting.
            if (app.state.contextDrafts.get(scope) === contextSnapshot) {
                setContextDraft(app, scope);
            }

            if (disabledTools && app.state.toolDrafts.get(scope) === disabledTools) {
                setToolDraft(app, scope);
            }
        } catch (error) {
            setText((current) => current || raw);
            app.fail(error, steer ? 'Steering the agent' : 'Sending the message');
        } finally {
            finishComposerSubmission(app, scope, request);
        }
    };

    const selectCommand = (command: SlashCommand): void => {
        if (isSessionActionPending()) {
            return;
        }

        const action = SESSION_COMMANDS.some(({ id }) => id === command.id);

        if (action) {
            void submit(false, command.id);
        } else {
            setText(command.apply(text));
            setDismissed(true);
        }
    };

    const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
        if (
            event.key === 'Enter' &&
            (event.ctrlKey || event.metaKey) &&
            !event.shiftKey &&
            !event.nativeEvent.isComposing &&
            running
        ) {
            event.preventDefault();

            if (!event.repeat) {
                void submit(true);
            }

            return;
        }

        if (slash && matches.length > 0 && !isSessionActionPending()) {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                setHighlight(
                    (current) => (current + (event.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length,
                );

                return;
            }

            if (event.key === 'Enter' || event.key === 'Tab') {
                event.preventDefault();
                const command = matches[highlight % matches.length];

                if (event.key === 'Tab' && SESSION_COMMANDS.some(({ id }) => id === command.id)) {
                    setText(command.id);
                    setDismissed(true);
                } else {
                    selectCommand(command);
                }

                return;
            }

            if (event.key === 'Escape') {
                event.preventDefault();
                setDismissed(true);

                return;
            }
        }

        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void submit();
        }
    };

    const modeId = session ? session.view.modeId : draft.modeId;
    const completedRun = session?.view.runStatus?.current;
    const handoffs =
        completedRun?.state === 'complete' && completedRun.modeId === modeId && session?.view.status === 'live'
            ? state.modes.find((mode) => mode.id === modeId)?.handoffs
            : undefined;
    const handoffDisabled =
        pickerDisabled || collectingContext || !!commandProgress || !!session?.view.queuedMessages.length;

    const followHandoff = async (handoff: NonNullable<ModeInfo['handoffs']>[number]): Promise<void> => {
        const current = session?.connection.view.state;

        if (
            !session ||
            !current ||
            handoffDisabled ||
            isSessionActionPending() ||
            app.state.contextCollections.has(scope) ||
            current.modeId !== modeId ||
            current.runStatus?.current?.id !== completedRun?.id ||
            current.running ||
            current.submitting ||
            current.queuedMessages.length > 0 ||
            (!handoff.send && app.state.promptDrafts.get(scope)?.trim())
        ) {
            return;
        }

        const model = handoff.model;
        const models = model ? app.state.models.filter((candidate) => candidate.hasApiKey) : [];
        const matches = model
            ? models.filter((candidate) =>
                  [
                      candidate.displayName,
                      candidate.modelName,
                      `${candidate.displayName ?? candidate.modelName} (${candidate.provider})`,
                  ].some((name) => name?.toLowerCase() === model.toLowerCase()),
              )
            : [];
        const targetModel =
            models.find((candidate) => candidate.id === model) ?? (matches.length === 1 ? matches[0] : undefined);

        if (model && !targetModel) {
            app.toast('info', `Handoff model is unavailable or ambiguous: ${model}`);

            return;
        }

        const request = beginComposerSubmission(app, scope);

        if (!request) {
            return;
        }

        try {
            await session.connection.switchMode(handoff.modeId);

            if (targetModel) {
                await session.connection.setSelection({ kind: 'model', modelId: targetModel.id });
            }

            if (isSessionActionPending() || session.connection.view.state.running) {
                throw new Error('A session action interrupted the handoff.');
            }

            if (handoff.send) {
                await session.connection.send(handoff.prompt);
            } else {
                setText((draftText) => (draftText.trim() ? draftText : handoff.prompt));
                textarea.current?.focus();
            }
        } catch (error) {
            setText((draftText) => (draftText.trim() ? draftText : handoff.prompt));
            app.fail(error, 'Handing off the conversation');
        } finally {
            finishComposerSubmission(app, scope, request);
        }
    };
    const efforts = activeModel?.reasoningEfforts;
    const summary = session && state.sessions.find(({ id }) => id === session.connection.threadId);
    const reasoning = session ? summary?.reasoning : draft.reasoning;
    const daybreakEnabled = Boolean(!routerId && modelId && summary?.daybreakModelId === modelId);
    const goal = session?.view.goal;
    const effort =
        reasoning && reasoning.modelId === modelId && efforts?.includes(reasoning.effort) ? reasoning.effort : null;
    const selectReasoning = async (selected: string | null): Promise<void> => {
        if (!modelId || pickerDisabled || isSessionActionPending()) {
            return;
        }

        if (!session) {
            app.updateDraft({ reasoning: selected === null ? undefined : { modelId, effort: selected } });

            return;
        }

        setSavingReasoning(true);

        try {
            await app.setReasoning(session.connection.threadId, session.connection.workspacePath, modelId, selected);
        } catch (error) {
            app.fail(error, 'Changing reasoning effort');
        } finally {
            setSavingReasoning(false);
        }
    };
    const selectModel = async (next: ModelSelection): Promise<void> => {
        if (pickerDisabled || isSessionActionPending()) {
            return;
        }

        setSavingSelection(true);

        try {
            if (!session) {
                await app.selectDraftModel(next);
            } else {
                await session.connection.setSelection(next);
                await app.loadModels();
            }
        } catch (error) {
            app.fail(error, 'Switching the model');
        } finally {
            setSavingSelection(false);
        }
    };
    const usingChatGptPlan =
        (!routerId || Boolean(routingDecision)) &&
        modelId?.startsWith('chatgpt/') &&
        state.models.some((model) => model.id === modelId && model.hasApiKey);
    const defaultPermissions = state.settings?.permissionPreset ?? 'manual';
    const permissions = session ? presetOf(session.view) : (draft.permissions ?? defaultPermissions);
    const workspace = state.workspaces.find((candidate) => candidate.path === workspacePath);
    const sandboxSettings = state.settings?.dockerSandboxes;
    const sandboxProfiles = sandboxSettings?.profiles ?? [];
    const sandboxProfileId = session ? summary?.sandboxProfileId : draft.sandboxProfileId;
    const defaultSandboxId = sandboxSettings?.assignments.find(
        (entry) => entry.workspacePath === workspacePath,
    )?.profileId;
    const defaultSandboxName = sandboxProfiles.find(({ id }) => id === defaultSandboxId)?.name ?? 'Local (host)';
    const selectSandbox = async (value: string): Promise<void> => {
        if (!workspacePath || pickerDisabled || isSessionActionPending()) {
            return;
        }

        const selection = value === 'local' ? null : value;

        if (!session) {
            app.updateDraft({ sandboxProfileId: selection === 'workspace' ? undefined : selection });

            return;
        }

        setSavingSandbox(true);

        try {
            await app.setChatSandbox(session.connection.threadId, workspacePath, selection);
        } catch (error) {
            app.fail(error, 'Changing the chat sandbox');
        } finally {
            setSavingSandbox(false);
        }
    };

    const workspaceMenu = (
        <Dropdown
            align="start"
            up
            triggerClass={`htp-chip ${workspace ? '' : 'htp-chip--muted'}`}
            triggerTitle={workspacePath ? `Workspace: ${workspacePath}` : 'Quick chat without a workspace'}
            label={
                <>
                    <Icon name="folder" size={15} />
                    <span className="htp-truncate">{workspace ? workspaceName(workspace.path) : 'No workspace'}</span>
                    {!session && workspace?.branch && (
                        <span className="htp-chip__hint htp-truncate" title={workspace.branch}>
                            {workspace.branch}
                        </span>
                    )}
                </>
            }
        >
            {(close) => [
                <DropdownItem
                    key="quick"
                    active={workspacePath === undefined}
                    icon="message"
                    detail="Chat without file access"
                    onSelect={() => {
                        close();
                        app.selectWorkspace();
                    }}
                >
                    No workspace
                </DropdownItem>,
                ...(state.workspaces.length > 0 ? [<DropdownHeader key="open">Open</DropdownHeader>] : []),
                ...state.workspaces.map((candidate) => (
                    <DropdownItem
                        key={candidate.path}
                        active={candidate.path === workspacePath}
                        icon="folder"
                        detail={workspaceHome(candidate.path, state.runtime?.homeDir)}
                        onSelect={() => {
                            close();
                            app.selectWorkspace(candidate.path);
                        }}
                    >
                        {workspaceName(candidate.path)}
                    </DropdownItem>
                )),
                ...(state.runtime?.recentWorkspaces.some(
                    (path) => !state.workspaces.some((candidate) => candidate.path === path),
                )
                    ? [
                          <DropdownDivider key="d" />,
                          <DropdownHeader key="recent">Recent</DropdownHeader>,
                          ...state.runtime.recentWorkspaces
                              .filter((path) => !state.workspaces.some((candidate) => candidate.path === path))
                              .map((path) => (
                                  <DropdownItem
                                      key={path}
                                      icon="folder"
                                      detail={workspaceHome(path, state.runtime?.homeDir)}
                                      onSelect={() => {
                                          close();
                                          void app.openWorkspace(path, { showDraft: true });
                                      }}
                                  >
                                      {workspaceName(path)}
                                  </DropdownItem>
                              )),
                      ]
                    : []),
                <DropdownDivider key="d2" />,
                <DropdownItem
                    key="pick"
                    icon="folder-open"
                    onSelect={() => {
                        close();
                        void app.pickWorkspace({ showDraft: true });
                    }}
                >
                    Open folder…
                </DropdownItem>,
            ]}
        </Dropdown>
    );

    function goalLabel(current: NonNullable<typeof goal>): string {
        if (current.waitingForUser) {
            return 'Goal waiting for input';
        }

        return current.status === 'done' ? 'Goal completed' : `Goal ${current.status}`;
    }

    function composerHint(): React.ReactNode {
        if (commandProgress) {
            return (
                <>
                    <Spinner /> {commandProgress}
                </>
            );
        }

        if (session?.view.status === 'error') {
            return 'Reconnecting…';
        }

        if (submitting || session?.view.submitting) {
            return (
                <>
                    <Spinner /> Preparing the request…
                </>
            );
        }

        if (running) {
            return (
                <>
                    <Spinner /> Enter queues · Ctrl/⌘+Enter steers
                </>
            );
        }

        return 'Enter to send · Shift+Enter for a new line · / for commands';
    }

    return (
        <div className={`htp-composer ${session ? '' : 'htp-composer--welcome'}`}>
            {handoffs && handoffs.length > 0 && (
                <div className="htp-composer__context" role="group" aria-label="Agent handoffs">
                    {handoffs.map((handoff, index) => (
                        <button
                            key={`${handoff.modeId}:${handoff.label}:${index}`}
                            className="cyber-btn cyber-btn--sm"
                            type="button"
                            disabled={handoffDisabled || (!handoff.send && !!text.trim())}
                            title={
                                !handoff.send && text.trim()
                                    ? 'Send or clear your draft to use this handoff'
                                    : handoff.prompt
                            }
                            onClick={() => {
                                followHandoff(handoff).catch((error: unknown) =>
                                    app.fail(error, 'Handing off the conversation'),
                                );
                            }}
                        >
                            {handoff.label}
                        </button>
                    ))}
                </div>
            )}
            <div className="htp-composer__context">
                {workspaceMenu}
                <ModePicker modes={state.modes} value={modeId} onSelect={selectMode} disabled={pickerDisabled} />
                <ComposerTools
                    key={JSON.stringify([scope, modeId])}
                    app={app}
                    workspacePath={workspacePath}
                    modeId={modeId}
                    pending={sessionActionPending || submitting || session?.view.status === 'connecting'}
                    disabledTools={disabledTools}
                    onChange={(names) => setToolDraft(app, scope, names)}
                />
                <ModelPicker
                    models={state.models}
                    value={modelId}
                    defaultModelId={state.defaultModelId}
                    routers={state.modelRouters}
                    routerId={routerId}
                    routerName={routingDecision?.routerName}
                    disabled={pickerDisabled}
                    onSelect={(id) => selectModel({ kind: 'model', modelId: id })}
                    onSelectRouter={(id) => selectModel({ kind: 'router', routerId: id })}
                />
                {routerId ? (
                    <span
                        className="htp-chip htp-chip--readonly"
                        title={
                            routingDecision
                                ? `${routingDecision.routeName} · ${routingDecision.modelId}`
                                : 'The router chooses reasoning effort on the first request'
                        }
                    >
                        Reasoning · {routingDecision ? effortLabel(routingDecision.effort ?? null) : 'By router'}
                    </span>
                ) : (
                    efforts &&
                    efforts.length > 0 && (
                        <ReasoningPicker
                            efforts={efforts}
                            value={effort}
                            onSelect={(selected) => {
                                void selectReasoning(selected);
                            }}
                            disabled={pickerDisabled}
                        />
                    )
                )}
                <PermissionPicker
                    value={permissions}
                    disabled={sessionActionPending}
                    onSelect={(preset) => {
                        if (isSessionActionPending()) {
                            return;
                        }

                        if (session) {
                            void applyPreset(app, session.connection, preset);
                        } else {
                            app.updateDraft({ permissions: preset === defaultPermissions ? undefined : preset });
                        }
                    }}
                />
                {workspacePath && (sandboxProfiles.length > 0 || sandboxProfileId !== undefined) && (
                    <select
                        aria-label="Chat sandbox"
                        title="Chat sandbox"
                        className="cyber-select cyber-select--sm"
                        disabled={pickerDisabled}
                        value={sandboxProfileId === null ? 'local' : (sandboxProfileId ?? 'workspace')}
                        onChange={(event) => {
                            void selectSandbox(event.target.value);
                        }}
                    >
                        <option value="workspace">Workspace default ({defaultSandboxName})</option>
                        <option value="local">Local (host)</option>
                        {sandboxProfileId && !sandboxProfiles.some(({ id }) => id === sandboxProfileId) && (
                            <option value={sandboxProfileId} disabled>
                                Unavailable Docker profile
                            </option>
                        )}
                        {sandboxProfiles.map(({ id, name }) => (
                            <option value={id} key={id}>
                                {name}
                            </option>
                        ))}
                    </select>
                )}
                <ComposerFileContext
                    key={scope}
                    app={app}
                    scope={scope}
                    workspacePath={workspacePath}
                    snapshot={contextSnapshot}
                    pending={collectingContext || sessionActionPending}
                />
            </div>
            {collectingContext && (
                <p role="status">
                    <Spinner /> Collecting file context…
                </p>
            )}
            {goal && (
                <button
                    className="htp-goal"
                    type="button"
                    title={goal.objective}
                    disabled={sessionActionPending}
                    onClick={() => {
                        if (isSessionActionPending()) {
                            return;
                        }

                        runGoalCommand(app, session.connection, 'status').catch((error: unknown) =>
                            app.fail(error, 'Viewing the goal'),
                        );
                    }}
                >
                    <Icon name="flag" size={14} />
                    <strong>{goalLabel(goal)}</strong>
                    <span className="htp-truncate">{goal.objective}</span>
                </button>
            )}
            <div className="htp-composer__box">
                {slash && matches.length > 0 && (
                    <ul className="htp-slash" role="listbox" aria-label="Commands">
                        {matches.map((command, index) => (
                            <li key={command.id}>
                                <button
                                    type="button"
                                    role="option"
                                    aria-selected={index === highlight % matches.length}
                                    className={`htp-slash__item ${index === highlight % matches.length ? 'htp-slash__item--active' : ''}`}
                                    onMouseDown={(event) => event.preventDefault()}
                                    onClick={() => {
                                        selectCommand(command);
                                        textarea.current?.focus();
                                    }}
                                >
                                    <Icon name={command.icon} size={15} />
                                    <span className="htp-slash__label">{command.label}</span>
                                    <span className="htp-slash__detail">{command.detail}</span>
                                </button>
                            </li>
                        ))}
                    </ul>
                )}
                <textarea
                    ref={textarea}
                    className="htp-composer__input"
                    value={text}
                    placeholder={running ? 'Steer the agent or queue a follow-up…' : placeholder}
                    autoFocus={autoFocus}
                    disabled={sessionActionPending || session?.view.status === 'connecting'}
                    onChange={(event) => {
                        setText(event.target.value);
                        setDismissed(false);
                        setHighlight(0);
                    }}
                    onKeyDown={onKeyDown}
                />
                <div className="htp-composer__bar">
                    <div className="htp-composer__feedback">
                        <span className="htp-composer__hint" role="status">
                            {composerHint()}
                        </span>
                        {daybreakEnabled && <span className="htp-composer__hint">Daybreak Blue on</span>}
                        {usingChatGptPlan && (
                            <a
                                className="htp-link"
                                href={CHATGPT_USAGE_URL}
                                target="_blank"
                                rel="noreferrer"
                                title="Manage ChatGPT usage"
                            >
                                Using ChatGPT plan
                            </a>
                        )}
                    </div>
                    <div className="htp-composer__actions">
                        {running ? (
                            <>
                                <button
                                    type="button"
                                    className="cyber-btn cyber-btn--sm cyber-btn--filled htp-send"
                                    title="Interrupt the current turn and send this direction (Ctrl/⌘+Enter)"
                                    disabled={submitDisabled || session.view.status !== 'live'}
                                    onClick={() => {
                                        void submit(true);
                                    }}
                                >
                                    <Icon name="arrow-up" size={14} /> Steer
                                </button>
                                <button
                                    type="button"
                                    className="cyber-btn cyber-btn--sm cyber-btn--magenta htp-send"
                                    title="Stop the agent (Esc)"
                                    disabled={sessionActionPending}
                                    onClick={() => {
                                        const current = session.connection.view.state;

                                        if (isSessionActionPending() || !(current.running || current.submitting)) {
                                            return;
                                        }

                                        session.connection
                                            .abort()
                                            .catch((error: unknown) => app.fail(error, 'Stopping the agent'));
                                    }}
                                >
                                    <Icon name="stop" size={14} /> Stop
                                </button>
                            </>
                        ) : (
                            <button
                                type="button"
                                className="cyber-btn cyber-btn--sm cyber-btn--filled htp-send"
                                title="Send (Enter)"
                                disabled={submitDisabled}
                                onClick={() => {
                                    void submit();
                                }}
                            >
                                <Icon name="arrow-up" size={14} /> Send
                            </button>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}
