import { BROWSER_TAB_LIMIT } from '../../shared/browser';
import { type ComposerDraft, transferComposerDraft } from '../lib/file-context';
import { Api, ApiError } from '../api/client';
import type { ModelSelection } from '../../shared/model-router';
import type {
    CreateScheduleRequest,
    Customizations,
    GitStatus,
    RuntimeEvent,
    ScheduleInfo,
    SessionSummary,
} from '../../shared/protocol';
import { errorMessage } from '../lib/format';
import {
    type ChoiceRequest,
    type ConfirmRequest,
    type DialogRequest,
    type EditorTab,
    type SessionAction,
    type SessionDraft,
    type TabKind,
    type TextRequest,
    type Toast,
    controllerIdFor as controllerIdOf,
    initialState,
    persistDraft,
    persistLayout,
    persistTerminals,
} from './app';
import { Store } from './store';

const SESSION_REFRESH_DEBOUNCE_MS = 250;
const GIT_REFRESH_DEBOUNCE_MS = 600;

/** What a dialog resolves with: a name, a yes or no, or `undefined` for a cancel. */
type DialogAnswer = string | boolean | undefined;

/**
 * Application controller: owns the API client, the global store, and every cross-cutting action
 * (boot, sessions, workspaces, tabs, toasts). Components call these methods and read the store.
 */
export class AppController {
    public readonly store = new Store(initialState());
    #api: Api | null = null;
    #stopEvents: (() => void) | null = null;
    #sessionTimer: ReturnType<typeof setTimeout> | undefined;
    #gitTimer: ReturnType<typeof setTimeout> | undefined;
    #toastId = 0;
    #dialogId = 0;
    /** Resolves the dialog on screen, in the order the dialogs were asked. */
    readonly #dialogAnswers: ((answer: DialogAnswer) => void)[] = [];
    #shellHooked = false;
    #requestedWorkspace: string | undefined;
    readonly #closingWorkspaces = new Set<string>();
    #workspaceRefresh = 0;
    #workspaceSelection = 0;
    #modelLoad = 0;
    #draftModelSelection = 0;
    #pendingDraftModelSelection: Promise<void> | undefined;
    readonly #draftModelSelectionWaiters = new Set<{
        resolve: () => void;
        reject: (error: unknown) => void;
    }>();
    #modelRouterLoad = 0;
    #classifierLoad = 0;
    #sessionLoad = 0;
    #latestSessionRefresh: { load: number; applied: Promise<boolean> } | undefined;
    #customizationLoad?: { workspacePath: string; mcpServers?: Customizations['mcpServers'] };
    #customizationsNeedRetry = false;
    readonly #openingPrompts = new Map<string, { content: string; draft?: ComposerDraft }>();
    #lastTerminalTabId: string | undefined;
    #terminalReturnTabId: string | undefined;
    #pendingFileMutations = 0;
    #fileMutationGeneration = 0;
    #fileOperations: Promise<void> = Promise.resolve();
    readonly #closedTabVersions = new Map<string, number>();

    #runFileOperation<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.#fileOperations.then(operation);
        this.#fileOperations = result.then(
            () => undefined,
            () => undefined,
        );

        return result;
    }

    public async runFileMutation<T>(operation: () => Promise<T>): Promise<T> {
        this.#pendingFileMutations += 1;
        this.#fileMutationGeneration += 1;

        try {
            return await this.#runFileOperation(operation);
        } finally {
            this.#pendingFileMutations -= 1;
        }
    }

    public get fileMutationGeneration(): number {
        return this.#fileMutationGeneration;
    }

    public async runFileCreation<T>(generation: number, operation: () => Promise<T>): Promise<T> {
        if (this.#pendingFileMutations > 0 || generation !== this.#fileMutationGeneration) {
            throw new Error('The file tree changed. Select the destination again and retry.');
        }

        return this.runFileMutation(operation);
    }

    public async saveFile(tabId: string, content: string): Promise<boolean> {
        const version = this.#closedTabVersions.get(tabId) ?? 0;

        return this.#runFileOperation(async () => {
            const tab = this.state.tabs.find((open) => open.id === tabId && open.kind === 'file');

            if (!tab?.path || (this.#closedTabVersions.get(tabId) ?? 0) !== version) {
                return false;
            }

            await this.api.writeFile(tab.path, content);
            this.filesChanged();
            this.scheduleGitRefresh(tab.workspacePath);

            return true;
        });
    }

    #fileOpeningBlocked(): boolean {
        if (this.#pendingFileMutations === 0) {
            return false;
        }

        this.toast('warning', 'File operation in progress', 'Try opening the file again when the operation finishes.');

        return true;
    }

    public get state() {
        return this.store.state;
    }

    /** The API client; throws while the runtime is not connected yet. */
    public get api(): Api {
        if (!this.#api) {
            throw new Error('The runtime is not connected');
        }

        return this.#api;
    }

    public set(patch: Parameters<Store<typeof this.state>['set']>[0]): void {
        const previous = this.state;
        this.store.set(patch);
        const next = this.state;

        if (
            previous.tabs !== next.tabs ||
            previous.activeTabId !== next.activeTabId ||
            previous.activeSessionId !== next.activeSessionId
        ) {
            persistTerminals(next);
        }
    }

    public toast(kind: Toast['kind'], message: string, detail?: string): void {
        const toast: Toast = { id: ++this.#toastId, kind, message, detail };
        this.set((state) => ({ toasts: [...state.toasts, toast] }));
        setTimeout(() => this.dismissToast(toast.id), kind === 'error' ? 12_000 : 5_000);
    }

    public dismissToast(id: number): void {
        this.set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) }));
    }

    /** Asks for a name in a dialog of the window. Resolves with it, or with `undefined` when the user cancels. */
    public askText(request: Omit<TextRequest, 'kind'>): Promise<string | undefined> {
        return this.#ask({ kind: 'text', ...request }).then((answer) =>
            typeof answer === 'string' ? answer : undefined,
        );
    }

    /** Asks a yes-or-no question in a dialog of the window. Resolves with the answer. */
    public confirm(request: Omit<ConfirmRequest, 'kind'>): Promise<boolean> {
        return this.#ask({ kind: 'confirm', ...request }).then((answer) => answer === true);
    }

    public choose(request: Omit<ChoiceRequest, 'kind'>): Promise<string | undefined> {
        return this.#ask({ kind: 'choice', ...request }).then((answer) =>
            typeof answer === 'string' ? answer : undefined,
        );
    }

    #ask(request: DialogRequest): Promise<DialogAnswer> {
        return new Promise((resolve) => {
            this.#dialogAnswers.push(resolve);
            this.set((state) => ({ dialogs: [...state.dialogs, { ...request, id: ++this.#dialogId }] }));
        });
    }

    /** Called by the dialog on screen with the user's answer; `undefined` is a cancel. */
    public answerDialog(answer: DialogAnswer): void {
        const request = this.state.dialogs.at(0);

        if (!request) {
            return;
        }

        this.set((state) => ({ dialogs: state.dialogs.slice(1) }));
        this.#dialogAnswers.shift()?.(answer);
    }

    /** Reports a failed action to the user instead of letting it vanish in the console. */
    public fail(error: unknown, what: string): void {
        const message = error instanceof ApiError ? error.message : errorMessage(error);
        console.error(`${what} failed:`, error);
        this.toast('error', `${what} failed`, message);
    }

    /**
     * Connects to the runtime: waits for the shell to report the runtime's address, then loads everything the
     * first paint needs. Outside Electron the address can come from `?server=&token=` for UI development.
     */
    public async boot(): Promise<void> {
        if (window.htp && !this.#shellHooked) {
            this.#shellHooked = true;
            // The runtime may still be starting, or restart later: reconnect whenever its address changes.
            window.htp.onRuntime((state) => {
                const runtime = state as { type: string; url?: string; reason?: string };

                if (runtime.type === 'ready' && runtime.url && this.#api?.serverUrl !== runtime.url) {
                    void this.boot();
                } else if (runtime.type === 'restarting' || runtime.type === 'stopped') {
                    this.toast(
                        'warning',
                        runtime.type === 'stopped' ? 'Agent runtime stopped' : 'Agent runtime restarted',
                        runtime.reason,
                    );
                }
            });
            window.htp.onMenu((action) => {
                void this.menuAction(action);
            });
            window.htp.onOpenPath((path) => {
                // A folder from the command line can arrive before the runtime is up; open it once connected.
                this.#requestedWorkspace = path;

                if (this.#api) {
                    void this.openWorkspace(path);
                }
            });
        }

        const params = new URLSearchParams(window.location.search);
        const fromUrl = params.get('server')
            ? { serverUrl: params.get('server')!, token: params.get('token') ?? 'dev-token' }
            : undefined;
        const connection = fromUrl ?? (await window.htp?.bootstrap());

        if (!connection?.serverUrl) {
            this.set({ phase: 'waiting-runtime' });

            return;
        }

        const requested = (connection as { requestedPath?: unknown }).requestedPath;
        this.#requestedWorkspace ??= typeof requested === 'string' ? requested : undefined;
        this.#api = new Api(connection);
        this.set({ phase: 'connecting' });

        try {
            const [runtime, settings] = await Promise.all([this.api.bootstrap(), this.api.getSettings()]);
            this.set({ runtime, settings, workspaces: runtime.workspaces });
            this.#stopEvents?.();
            this.#stopEvents = this.api.events(
                (event) => this.handleEvent(event),
                (open) => this.handleEventStreamStatus(open),
            );
            await this.refreshSessions();

            // The workspace comes first. A runtime that has just started, or restarted, does not have it open yet, and
            // nothing can be loaded for a workspace that is not open.
            if (this.#requestedWorkspace) {
                await this.openWorkspace(this.#requestedWorkspace);
            } else if (runtime.workspaces.length === 0 && settings.recentWorkspaces[0]) {
                await this.openWorkspace(settings.recentWorkspaces[0]);
            }

            // Models load in the background: a slow model catalog must not hold back the first paint. A chat without a
            // folder needs no workspace, so its models are ready to load; a folder that is not open yet is not.
            void this.loadModels();
            void this.loadModelRouters();
            void this.loadClassifierModels();

            if (!this.state.draft.workspacePath && runtime.workspaces[0]) {
                this.set((state) => ({ draft: { ...state.draft, workspacePath: runtime.workspaces[0].path } }));
            }

            this.set({ phase: 'ready' });
        } catch (error) {
            this.set({ phase: 'error', runtimeError: errorMessage(error) });
        }
    }

    public handleEventStreamStatus(open: boolean): void {
        const reconnecting = open && this.state.eventStream === 'closed';
        this.set({ eventStream: open ? 'open' : 'closed' });

        if (reconnecting && (this.state.customizations || this.#customizationLoad || this.#customizationsNeedRetry)) {
            void this.#loadCustomizationsFor(this.state.customizationsWorkspacePath);
        }
    }

    public async menuAction(action: string): Promise<void> {
        switch (action) {
            case 'new-session':
                await this.newSession();
                break;
            case 'open-folder':
                await this.pickWorkspace();
                break;
            case 'open-settings':
                this.openTab({ kind: 'settings', title: 'Settings' });
                break;
            case 'new-terminal':
                this.openTerminal();
                break;
            case 'toggle-terminal':
                this.toggleTerminal();
                break;
            case 'toggle-sidebar':
                this.set((state) => {
                    persistLayout({ ...state, sidebarOpen: !state.sidebarOpen });

                    return { sidebarOpen: !state.sidebarOpen };
                });
                break;
            case 'toggle-secondary':
                this.set((state) => {
                    persistLayout({ ...state, secondaryOpen: !state.secondaryOpen });

                    return { secondaryOpen: !state.secondaryOpen };
                });
                break;
            default:
                break;
        }
    }

    public handleEvent(event: RuntimeEvent): void {
        switch (event.type) {
            case 'workspaces-changed':
                void this.refreshWorkspaces();
                break;
            case 'sessions-changed':
                clearTimeout(this.#sessionTimer);
                this.#sessionTimer = setTimeout(() => {
                    void this.refreshSessions();
                }, SESSION_REFRESH_DEBOUNCE_MS);
                break;
            case 'customizations-changed':
                void this.loadCustomizations();
                void this.loadModelRouters();
                break;
            case 'models-changed':
                void this.loadModels();
                void this.loadModelRouters();
                void this.loadClassifierModels();
                break;
            case 'git-changed':
                this.scheduleGitRefresh(event.workspacePath);
                break;
            case 'mcp-status':
                if (this.#customizationLoad?.workspacePath === event.workspacePath) {
                    this.#customizationLoad.mcpServers = event.servers;
                }

                this.set((state) =>
                    state.customizations?.workspacePath === event.workspacePath
                        ? { customizations: { ...state.customizations, mcpServers: event.servers } }
                        : {},
                );
                break;
            case 'mcp-auth':
                this.toast('info', `Sign in to the "${event.server}" MCP server in your browser.`, event.url);
                break;
            default:
                break;
        }
    }

    public scheduleGitRefresh(workspacePath?: string): void {
        clearTimeout(this.#gitTimer);
        this.#gitTimer = setTimeout(() => {
            void this.refreshGit(workspacePath);
        }, GIT_REFRESH_DEBOUNCE_MS);
    }

    public async refreshWorkspaces(): Promise<void> {
        const refresh = ++this.#workspaceRefresh;
        const runtime = await this.api.bootstrap();

        if (refresh !== this.#workspaceRefresh) {
            return;
        }

        const openPaths = new Set(runtime.workspaces.map((workspace) => workspace.path));
        this.set((state) => {
            let draft = state.draft;

            if (draft.workspacePath !== undefined && !openPaths.has(draft.workspacePath)) {
                draft = { ...draft, workspacePath: runtime.workspaces[0]?.path };
                persistDraft(draft);
            }

            const selected = state.customizationsWorkspacePath;
            const customizationsClosed = selected !== undefined && !openPaths.has(selected);

            return {
                runtime,
                workspaces: runtime.workspaces,
                draft,
                ...(customizationsClosed
                    ? { customizations: null, customizationsWorkspacePath: draft.workspacePath }
                    : {}),
            };
        });
        void this.loadModels();
        await this.loadCustomizations();
    }

    #isWorkspaceAvailable(path: string | undefined): boolean {
        return (
            path === undefined ||
            (!this.#closingWorkspaces.has(path) && this.state.workspaces.some((workspace) => workspace.path === path))
        );
    }

    public async refreshSessions(): Promise<void> {
        await this.#startSessionRefresh().applied;
    }

    #startSessionRefresh(): { load: number; applied: Promise<boolean> } {
        const load = ++this.#sessionLoad;
        const refresh = { load, applied: this.#loadSessions(load) };
        this.#latestSessionRefresh = refresh;

        return refresh;
    }

    async #refreshSessionsAfterAction(): Promise<void> {
        let refresh = this.#startSessionRefresh();

        while (!(await refresh.applied)) {
            const latest = this.#latestSessionRefresh;
            // Follow a newer read rather than superseding it with another request.
            // A local reasoning update can invalidate a read without starting one.
            refresh = latest?.load === this.#sessionLoad ? latest : this.#startSessionRefresh();
        }
    }

    async #loadSessions(load: number): Promise<boolean> {
        const sessions = await this.api.sessions();

        if (load !== this.#sessionLoad) {
            return false;
        }

        const activeSessionId = this.state.activeSessionId;
        const activeRemoved =
            activeSessionId !== undefined && !sessions.some((session) => session.id === activeSessionId);
        const focusWelcomeComposer = !activeSessionId || this.state.sessionActions.get(activeSessionId) !== 'delete';
        this.set(activeRemoved ? { sessions, activeSessionId: undefined, focusWelcomeComposer } : { sessions });

        if (activeRemoved && this.state.activeSessionId === undefined) {
            this.selectSession(undefined, { focusWelcomeComposer });
        }

        const active = sessions.find((session) => session.id === this.state.activeSessionId);

        if (active?.workspacePath) {
            void this.loadSessionEdits(active.id, active.workspacePath);
        }

        return true;
    }

    #catalogWorkspacePath(): string | undefined {
        const active = this.state.sessions.find((session) => session.id === this.state.activeSessionId);

        return active ? active.workspacePath : this.state.draft.workspacePath;
    }

    public async loadModels(): Promise<void> {
        const workspacePath = this.#catalogWorkspacePath();
        const load = ++this.#modelLoad;

        if (!this.#isWorkspaceAvailable(workspacePath)) {
            return;
        }

        try {
            const response = await this.api.models(workspacePath);

            if (
                load !== this.#modelLoad ||
                workspacePath !== this.#catalogWorkspacePath() ||
                !this.#isWorkspaceAvailable(workspacePath)
            ) {
                return;
            }

            this.set({
                models: response.models,
                modes: response.modes,
                defaultModelId: response.defaultModelId,
            });
        } catch (error) {
            if (
                load === this.#modelLoad &&
                workspacePath === this.#catalogWorkspacePath() &&
                this.#isWorkspaceAvailable(workspacePath)
            ) {
                this.fail(error, 'Loading models');
            }
        }
    }

    public async loadModelRouters(): Promise<void> {
        const load = ++this.#modelRouterLoad;

        try {
            const { routers, issues } = await this.api.modelRouters();

            if (load === this.#modelRouterLoad) {
                this.set({ modelRouters: routers, modelRouterIssues: issues });
            }
        } catch (error) {
            if (load === this.#modelRouterLoad) {
                this.fail(error, 'Loading model routers');
            }
        }
    }

    public async loadClassifierModels(): Promise<void> {
        const load = ++this.#classifierLoad;

        try {
            const { models } = await this.api.classifierModels();

            if (load === this.#classifierLoad) {
                this.set({ classifierModels: models });
            }
        } catch (error) {
            if (load === this.#classifierLoad) {
                this.fail(error, 'Loading classifier models');
            }
        }
    }

    public async loadCustomizations(workspacePath?: string): Promise<void> {
        const target = workspacePath ?? this.state.customizationsWorkspacePath ?? this.state.draft.workspacePath;
        await this.#loadCustomizationsFor(target);
    }

    async #loadCustomizationsFor(target: string | undefined): Promise<void> {
        if (!this.#isWorkspaceAvailable(target)) {
            return;
        }

        const load = { workspacePath: target ?? '', mcpServers: undefined as Customizations['mcpServers'] | undefined };
        this.#customizationLoad = load;
        this.#customizationsNeedRetry = false;

        if (
            this.state.customizationsWorkspacePath !== target ||
            this.state.customizations?.workspacePath !== load.workspacePath
        ) {
            this.set({ customizationsWorkspacePath: target, customizations: null });
        }

        try {
            const customizations = await this.api.customizations(target);

            if (
                load === this.#customizationLoad &&
                this.state.customizationsWorkspacePath === target &&
                this.#isWorkspaceAvailable(target)
            ) {
                this.set({
                    customizations: load.mcpServers
                        ? { ...customizations, mcpServers: load.mcpServers }
                        : customizations,
                });
            }
        } catch (error) {
            if (
                load === this.#customizationLoad &&
                this.state.customizationsWorkspacePath === target &&
                this.#isWorkspaceAvailable(target)
            ) {
                this.#customizationsNeedRetry = true;
                this.fail(error, 'Loading customizations');
            }
        } finally {
            if (load === this.#customizationLoad) {
                this.#customizationLoad = undefined;
            }
        }
    }

    public async refreshSelectedCustomizations(workspacePath: string | undefined): Promise<void> {
        if (this.state.customizationsWorkspacePath === workspacePath) {
            await this.#loadCustomizationsFor(workspacePath);
        }
    }

    public async refreshWorkspaceCustomizations(
        workspacePath: string | undefined,
        options?: { force?: boolean },
    ): Promise<void> {
        await this.api.refreshWorkspace(workspacePath, options);
        await Promise.all([this.refreshSelectedCustomizations(workspacePath), this.loadModelRouters()]);
    }

    public async changeMcpServer(
        name: string,
        action: 'start' | 'stop' | 'sign-in',
        workspacePath?: string,
    ): Promise<void> {
        if (action === 'sign-in') {
            await this.api.authenticateMcp(name, workspacePath);
        } else {
            await this.api.mcpAction(name, action, workspacePath);
        }

        await this.refreshSelectedCustomizations(workspacePath);
    }

    public async refreshGit(workspacePath?: string): Promise<void> {
        const target = workspacePath ?? this.state.draft.workspacePath;

        if (!target) {
            this.set({ gitStatus: null, gitWorkspacePath: undefined });

            return;
        }

        try {
            const gitStatus: GitStatus = await this.api.gitStatus(target);
            this.set({ gitStatus, gitWorkspacePath: target });
        } catch (error) {
            this.fail(error, 'Refreshing changes');
        }
    }

    public async loadSessionEdits(threadId: string, workspacePath: string | undefined): Promise<void> {
        try {
            const sessionEdits = await this.api.sessionEdits(threadId, workspacePath);
            this.set({ sessionEdits });
        } catch (error) {
            this.fail(error, 'Loading session changes');
        }
    }

    public async loadAutomations(): Promise<void> {
        try {
            this.set({ automations: await this.api.automations() });
        } catch (error) {
            this.fail(error, 'Loading automations');
        }
    }

    /** Creates an automation. Resolves to whether it was created. */
    public async createAutomation(request: CreateScheduleRequest): Promise<boolean> {
        this.set({ busy: 'Creating the automation…' });

        try {
            const automation = await this.api.createAutomation(request);
            this.set((state) => ({
                automations: [...state.automations.filter((other) => other.id !== automation.id), automation],
            }));
            // Each automation owns the session its runs are posted to, which belongs in the session list.
            await this.refreshSessions();
            this.toast('success', `Created "${automation.name}"`, 'Its runs appear in a session of their own.');

            return true;
        } catch (error) {
            this.fail(error, 'Creating the automation');

            return false;
        } finally {
            this.set({ busy: null });
        }
    }

    /** Pauses, resumes, runs now or deletes an automation, then reloads the list. */
    public async automationAction(id: string, action: 'pause' | 'resume' | 'run' | 'delete'): Promise<void> {
        const name = this.state.automations.find((automation) => automation.id === id)?.name ?? 'automation';
        const verbs = { pause: 'Pausing', resume: 'Resuming', run: 'Starting', delete: 'Deleting' } as const;

        try {
            if (action === 'delete') {
                await this.api.deleteAutomation(id);
            } else {
                await this.api.automationAction(id, action);
            }

            await this.loadAutomations();

            if (action === 'delete') {
                await this.refreshSessions();
                this.toast('info', `Deleted "${name}"`);
            }
        } catch (error) {
            this.fail(error, `${verbs[action]} the automation`);
        }
    }

    /** Opens the session an automation posts its runs into. */
    public async openAutomationSession(automation: ScheduleInfo): Promise<void> {
        if (automation.threadId && !this.state.sessions.some((session) => session.id === automation.threadId)) {
            await this.refreshSessions();
        }

        this.selectSession(automation.threadId);
    }

    public async selectDraftModel(selection: ModelSelection): Promise<void> {
        const generation = ++this.#draftModelSelection;
        const pending = this.#applyDraftModelSelection(selection, generation);
        this.#pendingDraftModelSelection = pending;

        try {
            await pending;

            if (generation === this.#draftModelSelection) {
                for (const waiter of this.#draftModelSelectionWaiters) {
                    waiter.resolve();
                }
            }
        } catch (error) {
            if (generation === this.#draftModelSelection) {
                for (const waiter of this.#draftModelSelectionWaiters) {
                    waiter.reject(error);
                }
            }

            throw error;
        } finally {
            if (generation === this.#draftModelSelection) {
                this.#pendingDraftModelSelection = undefined;
                this.#draftModelSelectionWaiters.clear();
            }
        }
    }

    async #applyDraftModelSelection(selection: ModelSelection, generation: number): Promise<void> {
        if (selection.kind === 'model') {
            await this.api.recordModelSelection(selection.modelId);
        }

        if (generation !== this.#draftModelSelection) {
            return;
        }

        this.updateDraft({
            selection,
            modelId: selection.kind === 'model' ? selection.modelId : undefined,
        });
        await this.loadModels();
    }

    public updateDraft(patch: Partial<SessionDraft>): void {
        const previous = this.state.draft;
        const draft = { ...previous, ...patch };
        const workspaceChanged = previous.workspacePath !== draft.workspacePath;

        if (workspaceChanged) {
            persistDraft(draft);
        }

        this.set({ draft, ...(workspaceChanged ? { customizationsWorkspacePath: draft.workspacePath } : {}) });

        if (workspaceChanged) {
            void this.loadModels();
            void this.loadCustomizations(draft.workspacePath);
            void this.refreshGit(draft.workspacePath);
        }
    }

    public selectWorkspace(path?: string): void {
        this.#workspaceSelection += 1;

        if (this.state.busy?.startsWith('Opening ')) {
            this.set({ busy: null });
        }

        this.updateDraft({ workspacePath: path });
        const active = this.state.sessions.find(({ id }) => id === this.state.activeSessionId);

        if (active && active.workspacePath !== path) {
            this.selectSession();
        }
    }

    public async pickWorkspace(options: { showDraft?: boolean } = {}): Promise<void> {
        const picked = await window.htp?.pickFolder('Open a workspace folder');

        if (picked) {
            await this.openWorkspace(picked, options);
        }
    }

    public async openWorkspace(path: string, { showDraft = false }: { showDraft?: boolean } = {}): Promise<void> {
        const selection = ++this.#workspaceSelection;
        const sessionId = this.state.activeSessionId;
        const busy = `Opening ${path.slice(path.lastIndexOf('/') + 1)}…`;
        this.set({ busy });

        try {
            const workspace = await this.api.openWorkspace(path, { backgroundMcp: true });

            if (selection === this.#workspaceSelection) {
                this.set((state) => ({
                    workspaces: state.workspaces.some(({ path }) => path === workspace.path)
                        ? state.workspaces.map((item) => (item.path === workspace.path ? workspace : item))
                        : [...state.workspaces, workspace],
                }));

                if (!showDraft || this.state.activeSessionId !== sessionId) {
                    this.updateDraft({ workspacePath: workspace.path });
                } else {
                    this.selectWorkspace(workspace.path);
                }
            }

            void Promise.all([this.refreshWorkspaces(), this.refreshSessions()]).catch((error: unknown) =>
                this.fail(error, 'Refreshing workspaces'),
            );
        } catch (error) {
            this.fail(error, 'Opening workspace');
        } finally {
            if (selection === this.#workspaceSelection && this.state.busy === busy) {
                this.set({ busy: null });
            }
        }
    }

    public async closeWorkspace(path: string): Promise<void> {
        if (this.#closingWorkspaces.has(path)) {
            return;
        }

        this.#closingWorkspaces.add(path);

        try {
            await this.api.closeWorkspace(path);
            await this.refreshWorkspaces();
            await this.refreshSessions();
            this.scheduleGitRefresh();
        } catch (error) {
            this.fail(error, 'Closing workspace');
        } finally {
            this.#closingWorkspaces.delete(path);
        }
    }

    /** Starts a new session with the current draft options, opens it and returns it. */
    public async newSession(
        draftOverride?: Partial<SessionDraft>,
        openingPrompt?: string,
        openingDraft?: ComposerDraft,
    ): Promise<SessionSummary | undefined> {
        try {
            // Subscribe to the current generation, not an individual request that may be superseded.
            while (this.#pendingDraftModelSelection) {
                await new Promise<void>((resolve, reject) => {
                    this.#draftModelSelectionWaiters.add({ resolve, reject });
                });
            }

            const currentDraft = this.state.draft;
            const draft = { ...currentDraft, ...draftOverride };
            const modelId = draft.selection?.kind === 'model' ? draft.selection.modelId : draft.modelId;
            const effectiveDefault =
                this.state.modes.find((mode) => mode.id === draft.modeId)?.modelId ?? this.state.defaultModelId;
            const session = await this.api.createSession({
                workspacePath: draft.workspacePath,
                modeId: draft.modeId,
                modelId,
                selection: draft.selection,
                reasoning:
                    draft.selection?.kind !== 'router' && draft.reasoning?.modelId === (modelId ?? effectiveDefault)
                        ? draft.reasoning
                        : undefined,
                permissions: draft.permissions,
                externalHostFilesApproved: draft.permissions === 'allow-all' ? true : undefined,
                sandboxProfileId: draft.workspacePath ? draft.sandboxProfileId : undefined,
            });

            if (openingPrompt) {
                this.#openingPrompts.set(session.id, { content: openingPrompt, draft: openingDraft });
            }

            if (openingDraft) {
                transferComposerDraft(this, session.workspacePath, session.id, openingDraft);
            }

            this.set((state) => ({
                sessions: [session, ...state.sessions.filter((other) => other.id !== session.id)],
                ...(state.draft === currentDraft
                    ? {
                          draft: {
                              ...currentDraft,
                              modeId: undefined,
                              modelId: undefined,
                              selection: undefined,
                              reasoning: undefined,
                              permissions:
                                  draftOverride?.permissions === undefined ? undefined : currentDraft.permissions,
                              sandboxProfileId:
                                  draftOverride?.sandboxProfileId === undefined
                                      ? undefined
                                      : currentDraft.sandboxProfileId,
                          },
                      }
                    : {}),
            }));
            this.selectSession(session.id);

            return session;
        } catch (error) {
            this.fail(error, 'Starting the session');

            return undefined;
        }
    }

    public openingPrompt(id: string): string | undefined {
        return this.#openingPrompts.get(id)?.content;
    }

    public takeOpeningPrompt(id: string): { content: string; draft?: ComposerDraft } | undefined {
        const content = this.#openingPrompts.get(id);
        this.#openingPrompts.delete(id);

        return content;
    }

    public async setReasoning(
        threadId: string,
        workspacePath: string | undefined,
        modelId: string,
        effort: string | null,
    ): Promise<void> {
        if (this.state.sessionActions.has(threadId)) {
            return;
        }

        await this.api.setReasoning(threadId, workspacePath, modelId, effort);
        this.#sessionLoad += 1;
        this.set((state) => ({
            sessions: state.sessions.map((session) =>
                session.id === threadId
                    ? { ...session, reasoning: effort === null ? undefined : { modelId, effort } }
                    : session,
            ),
        }));
    }

    public async setChatSandbox(threadId: string, workspacePath: string, selection: string | null): Promise<void> {
        await this.api.setChatSandbox(threadId, workspacePath, selection);
        this.#sessionLoad += 1;
        this.set((state) => ({
            sessions: state.sessions.map((session) =>
                session.id === threadId
                    ? { ...session, sandboxProfileId: selection === 'workspace' ? undefined : selection }
                    : session,
            ),
        }));
    }

    /** Activate a historical folder only when its conversation or actions are requested. */
    async #ensureSessionWorkspace(session: SessionSummary | undefined): Promise<void> {
        const path = session?.workspacePath;

        if (!path || this.state.workspaces.some((workspace) => workspace.path === path)) {
            return;
        }

        const workspace = await this.api.openWorkspace(path, { backgroundMcp: true });
        this.set((state) => ({
            workspaces: [...state.workspaces.filter((item) => item.path !== workspace.path), workspace],
        }));
    }

    public async renameSession(id: string, title: string): Promise<void> {
        if (this.state.sessionActions.has(id)) {
            return;
        }

        const session = this.state.sessions.find((candidate) => candidate.id === id);

        try {
            await this.#ensureSessionWorkspace(session);

            if (this.state.sessionActions.has(id)) {
                return;
            }

            await this.api.renameSession(id, title, session?.workspacePath);
            await this.refreshSessions();
        } catch (error) {
            this.fail(error, 'Renaming the session');
        }
    }

    public async setSessionDone(id: string, done: boolean): Promise<void> {
        await this.#runSessionAction(id, done ? 'archive' : 'restore', async (session) => {
            await this.api.markDone(id, session.workspacePath, done);
        });
    }

    public async deleteSession(id: string): Promise<void> {
        await this.#runSessionAction(id, 'delete', async (session) => {
            await this.api.deleteSession(id, session.workspacePath);
            this.#openingPrompts.delete(id);
        });
    }

    async #runSessionAction(
        id: string,
        action: SessionAction,
        run: (session: SessionSummary) => Promise<void>,
    ): Promise<void> {
        const session = this.state.sessions.find((candidate) => candidate.id === id);

        if (!session || this.state.sessionActions.has(id)) {
            return;
        }

        this.set((state) => ({ sessionActions: new Map(state.sessionActions).set(id, action) }));

        try {
            await this.#ensureSessionWorkspace(session);
            await run(session);
            await this.#refreshSessionsAfterAction();

            if (action === 'delete' && this.state.activeSessionId === id) {
                this.selectSession(undefined, { focusWelcomeComposer: false });
            }
        } catch (error) {
            const operation = {
                archive: 'Archiving the session',
                restore: 'Restoring the session',
                delete: 'Deleting the session',
            }[action];

            this.fail(error, operation);
        } finally {
            const sessionActions = new Map(this.state.sessionActions);
            sessionActions.delete(id);
            this.set({ sessionActions });
        }
    }

    /** Shows a session, or the welcome screen when `id` is omitted. */
    public selectSession(id?: string, { focusWelcomeComposer = true } = {}): void {
        this.set({
            activeSessionId: id,
            focusWelcomeComposer,
            activeTabId: undefined,
            sessionEdits: [],
            models: [],
            modes: [],
            defaultModelId: undefined,
        });
        const session = this.state.sessions.find((candidate) => candidate.id === id);

        if (session?.workspacePath) {
            void this.#ensureSessionWorkspace(session)
                .then(() => {
                    if (this.state.activeSessionId !== id) {
                        return;
                    }

                    void this.loadModels();
                    void this.refreshGit(session.workspacePath);
                    void this.loadSessionEdits(session.id, session.workspacePath);

                    if (session.workspacePath !== this.state.customizationsWorkspacePath) {
                        void this.loadCustomizations(session.workspacePath);
                    }
                })
                .catch((error: unknown) => this.fail(error, 'Opening the session workspace'));
        } else {
            void this.loadModels();
        }
    }

    public openTab(tab: Omit<EditorTab, 'id'>, options: { activate?: boolean; id?: string } = {}): string {
        let id = options.id ?? (tab.kind === 'file' ? `file:${tab.path}` : `${tab.kind}:${tab.path ?? tab.title}`);

        if (tab.kind === 'file' || tab.kind === 'diff') {
            const existingTab = this.state.tabs.find(
                (open) =>
                    open.kind === tab.kind &&
                    open.path === tab.path &&
                    (tab.kind !== 'diff' || open.workspacePath === tab.workspacePath),
            );

            if (existingTab) {
                id = existingTab.id;
            } else if (this.state.tabs.some((open) => open.id === id)) {
                id = `${tab.kind}:${crypto.randomUUID()}`;
            }
        }

        this.set((state) => {
            const existing = state.tabs.find((open) => open.id === id);
            const next: EditorTab = { ...tab, id, ...(existing ? { title: existing.title } : {}) };

            return {
                tabs: existing ? state.tabs.map((open) => (open.id === id ? next : open)) : [...state.tabs, next],
                activeTabId: options.activate === false ? state.activeTabId : id,
            };
        });

        return id;
    }

    public closeTab(id: string, options: { preserveEditorTabFocus?: boolean } = {}): void {
        this.#closedTabVersions.set(id, (this.#closedTabVersions.get(id) ?? 0) + 1);
        this.set((state) => {
            const index = state.tabs.findIndex((tab) => tab.id === id);

            if (index < 0) {
                return {};
            }

            const tabs = state.tabs.filter((tab) => tab.id !== id);
            const activeTabId =
                state.activeTabId === id ? tabs[Math.min(index, tabs.length - 1)]?.id : state.activeTabId;

            return {
                tabs,
                activeTabId,
                ...(state.activeTabId === id && { preserveEditorTabFocus: options.preserveEditorTabFocus }),
            };
        });
    }

    public activateTab(id?: string, options: { preserveEditorTabFocus?: boolean } = {}): void {
        const { activeTabId, tabs } = this.state;

        if (tabs.some((tab) => tab.id === id && tab.kind === 'terminal')) {
            if (!tabs.some((tab) => tab.id === activeTabId && tab.kind === 'terminal')) {
                this.#terminalReturnTabId = activeTabId;
            }

            this.#lastTerminalTabId = id;
        }

        this.set({ activeTabId: id, preserveEditorTabFocus: options.preserveEditorTabFocus });

        if (id === 'customizations' && activeTabId !== id) {
            void this.#scanCustomizations();
        }
    }

    public toggleTerminal(): void {
        const { activeTabId, dialogs, tabs } = this.state;

        if (!window.htp || dialogs.length > 0) {
            return;
        }

        if (tabs.some((tab) => tab.id === activeTabId && tab.kind === 'terminal')) {
            this.#lastTerminalTabId = activeTabId;
            this.activateTab(tabs.find((tab) => tab.id === this.#terminalReturnTabId)?.id);

            return;
        }

        const terminal =
            tabs.find((tab) => tab.id === this.#lastTerminalTabId) ?? tabs.findLast((tab) => tab.kind === 'terminal');

        if (terminal) {
            this.activateTab(terminal.id);
        } else {
            this.openTerminal();
        }
    }

    public openBrowser(): void {
        if (!window.htp) {
            return;
        }

        if (this.state.tabs.filter((tab) => tab.kind === 'browser').length >= BROWSER_TAB_LIMIT) {
            this.toast('error', 'Close an existing browser before opening more than eight tabs.');

            return;
        }

        this.openTab({ kind: 'browser', title: 'Browser' }, { id: crypto.randomUUID() });
    }

    public openTerminal(): void {
        if (!window.htp || this.state.phase !== 'ready') {
            return;
        }

        const { activeTabId, activeSessionId, tabs, sessions, draft, workspaces } = this.state;
        const workspacePath = tabs.find((tab) => tab.id === activeTabId)?.workspacePath;
        const session = sessions.find((candidate) => candidate.id === activeSessionId);
        const currentPath = workspacePath ?? (session ? session.workspacePath : draft.workspacePath);
        const cwd = workspaces.find((workspace) => workspace.path === currentPath)?.path;
        const id = this.openTab(
            { kind: 'terminal', title: 'Terminal', workspacePath: cwd },
            { id: crypto.randomUUID(), activate: false },
        );

        this.activateTab(id);
    }

    public async openTabKind(kind: TabKind, title: string): Promise<void> {
        this.openTab({ kind, title }, { id: kind });

        if (kind === 'customizations') {
            await this.#scanCustomizations();
        } else if (kind === 'automations') {
            await this.loadAutomations();
        }
    }

    async #scanCustomizations(): Promise<void> {
        const workspace = this.state.customizationsWorkspacePath ?? this.state.draft.workspacePath;

        try {
            await this.api.refreshWorkspace(workspace, { force: false });
        } catch (error) {
            this.fail(error, 'Rescanning customizations');
        }

        await this.loadCustomizations();
    }

    public async openFile(path: string, workspacePath?: string, relativePath?: string): Promise<void> {
        if (this.#fileOpeningBlocked()) {
            return;
        }

        this.openTab({ kind: 'file', title: path.slice(path.lastIndexOf('/') + 1), path, workspacePath, relativePath });
    }

    /** Opens a file at a 1-based line, e.g. from a tool call or a go-to-definition result. */
    public async revealFile(path: string, line?: number, column?: number): Promise<void> {
        if (this.#fileOpeningBlocked()) {
            return;
        }

        const file = path.startsWith('/') ? path : path.replaceAll('\\', '/');
        const workspace = this.state.workspaces.find((candidate) =>
            file.startsWith(
                `${candidate.path.startsWith('/') ? candidate.path : candidate.path.replaceAll('\\', '/')}/`,
            ),
        );

        this.openTab(
            {
                kind: 'file',
                title: file.slice(file.lastIndexOf('/') + 1),
                path: file,
                workspacePath: workspace?.path,
                relativePath: workspace ? file.slice(workspace.path.length + 1) : file,
                position: line === undefined ? undefined : { line, column },
            },
            { id: `file:${file}` },
        );
    }

    public async openDiff(workspacePath: string, path: string, previousPath?: string): Promise<void> {
        if (this.#fileOpeningBlocked()) {
            return;
        }

        const generation = this.#fileMutationGeneration;

        try {
            const diff = await this.api.gitDiff(workspacePath, path);

            if (generation !== this.#fileMutationGeneration) {
                this.toast('warning', 'File operation occurred', 'Try opening the diff again.');

                return;
            }

            this.openTab(
                {
                    kind: 'diff',
                    title: `${path.slice(path.lastIndexOf('/') + 1)} (diff)`,
                    path: `${workspacePath}/${path}`,
                    workspacePath,
                    relativePath: path,
                    diff: {
                        original: diff.original,
                        modified: diff.modified,
                        originalTitle: previousPath ?? `${path} (HEAD)`,
                        modifiedTitle: path,
                    },
                },
                { id: `diff:${workspacePath}:${path}` },
            );
        } catch (error) {
            this.fail(error, 'Opening the diff');
        }
    }

    public async openPlan(threadId: string, workspacePath: string | undefined, path: string): Promise<void> {
        try {
            const { plan } = await this.api.plan(threadId, workspacePath, path);
            this.openTab(
                {
                    kind: 'plan',
                    title: `${path.slice(path.lastIndexOf('/') + 1)} (plan)`,
                    path,
                    workspacePath,
                    threadId,
                },
                { id: `plan:${threadId}` },
            );
            this.set((state) => ({
                tabs: state.tabs.map((tab) =>
                    tab.id === `plan:${threadId}`
                        ? { ...tab, diff: { original: '', modified: plan, originalTitle: '', modifiedTitle: path } }
                        : tab,
                ),
            }));
        } catch (error) {
            this.fail(error, 'Opening the plan');
        }
    }

    /** The Mastra controller key that serves a workspace; quick chats use the controller without one. */
    public controllerFor(workspacePath: string | undefined): string {
        return controllerIdOf(this.state, workspacePath);
    }

    public filesChanged(): void {
        this.set((state) => ({ fileRevision: state.fileRevision + 1 }));
    }
}

/** The single application controller used by the component tree. */
export const app = new AppController();
