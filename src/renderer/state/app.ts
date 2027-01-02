import type { FileContextSnapshot } from '../../shared/file-context';
import type {
    AppSettings,
    Customizations,
    GitFileInfo,
    GitStatus,
    ModeInfo,
    ModelInfo,
    PermissionPreset,
    RuntimeInfo,
    ScheduleInfo,
    SessionSummary,
    WorkspaceInfo,
} from '../../shared/protocol';
import { CONTROLLER_KEY_QUICK } from '../../shared/constants';
import type { FilePosition } from '../../shared/file-links';
import type { ModelRouterDefinition, ModelRouterDiagnostic, ModelSelection } from '../../shared/model-router';
import type { ClassifierModelInfo } from '../api/client';

export type TabKind =
    | 'file'
    | 'diff'
    | 'customizations'
    | 'automations'
    | 'workflows'
    | 'memories'
    | 'settings'
    | 'plan'
    | 'terminal'
    | 'browser';

export interface EditorTab {
    id: string;
    kind: TabKind;
    title: string;
    /** Absolute file path for file tabs, and the target file for diffs and plans. */
    path?: string;
    workspacePath?: string;
    /** Repository-relative path shown in the tab, when the file belongs to an open workspace. */
    relativePath?: string;
    position?: FilePosition;
    diff?: { original: string; modified: string; originalTitle: string; modifiedTitle: string };
    threadId?: string;
}

export interface Toast {
    id: number;
    kind: 'info' | 'success' | 'warning' | 'error';
    message: string;
    detail?: string;
}

/** A name asked of the user, in a dialog of the window. */
export interface TextRequest {
    kind: 'text';
    title: string;
    /** Shown above the field: what is to be named. */
    label: string;
    value?: string;
    placeholder?: string;
    multiline?: boolean;
    /** `OK` when left out. */
    confirmLabel?: string;
    /** `Cancel` when left out. */
    cancelLabel?: string;
}

/** A yes-or-no question, in a dialog of the window. */
export interface ConfirmRequest {
    kind: 'confirm';
    title: string;
    message: string;
    description?: string;
    monospace?: boolean;
    /** `OK` when left out. */
    confirmLabel?: string;
    /** `Cancel` when left out. */
    cancelLabel?: string;
    /** For a choice that cannot be taken back, which the confirming button shows. */
    danger?: boolean;
}

export interface ChoiceRequest {
    kind: 'choice';
    title: string;
    choices: readonly { value: string; label: string }[];
}

export type DialogRequest = TextRequest | ConfirmRequest | ChoiceRequest;

/** Options for the next session, chosen on the welcome screen. */
export interface SessionDraft {
    /** `undefined` means no workspace (quick chat). */
    workspacePath?: string;
    modeId?: string;
    modelId?: string;
    selection?: ModelSelection;
    reasoning?: SessionSummary['reasoning'];
    sandboxProfileId?: SessionSummary['sandboxProfileId'];
    permissions?: PermissionPreset;
}

export type SessionAction = 'archive' | 'restore' | 'delete';

export interface AppState {
    phase: 'waiting-runtime' | 'connecting' | 'ready' | 'error';
    runtimeError?: string;
    runtime: RuntimeInfo | null;
    settings: AppSettings | null;
    workspaces: WorkspaceInfo[];
    sessions: SessionSummary[];
    sessionActions: ReadonlyMap<string, SessionAction>;
    activeSessionId?: string;
    /** Use the welcome composer’s autofocus unless a session deletion should preserve the current focus. */
    focusWelcomeComposer?: boolean;
    draft: SessionDraft;
    models: ModelInfo[];
    modelRouters: ModelRouterDefinition[];
    modelRouterIssues?: ModelRouterDiagnostic[];
    classifierModels: ClassifierModelInfo[];
    modes: ModeInfo[];
    defaultModelId?: string;
    customizations: Customizations | null;
    customizationsWorkspacePath?: string;
    automations: ScheduleInfo[];
    tabs: EditorTab[];
    activeTabId?: string;
    /** Keyboard navigation and focused tab closure keep focus in the editor strip rather than xterm. */
    preserveEditorTabFocus?: boolean;
    sidebarOpen: boolean;
    secondaryOpen: boolean;
    /** Bumped whenever a file changes so trees and editors can refresh. */
    fileRevision: number;
    gitStatus: GitStatus | null;
    /** Workspace the cached `gitStatus` belongs to. */
    gitWorkspacePath?: string;
    sessionEdits: GitFileInfo[];
    toasts: Toast[];
    /** Questions waiting for the user; the first one is on screen. */
    dialogs: (DialogRequest & { id: number })[];
    promptDrafts: ReadonlyMap<string, string>;
    toolDrafts: ReadonlyMap<string, readonly string[]>;
    contextDrafts: ReadonlyMap<string, FileContextSnapshot>;
    contextCollections: ReadonlyMap<string, symbol>;
    composerSubmissions: ReadonlyMap<string, symbol>;
    commandProgress: ReadonlyMap<string, string>;
    eventStream: 'connecting' | 'open' | 'closed';
    /** Progress indicator shown in the status bar while an operation runs. */
    busy: string | null;
}

const LAYOUT_KEY = 'htp.layout';
const DRAFT_KEY = 'htp.draft';
const THEME_KEY = 'htp.theme';
const TERMINALS_KEY = 'htp.terminals';

function isSavedTerminal(value: unknown): value is EditorTab {
    if (!value || typeof value !== 'object') {
        return false;
    }

    const tab = value as Partial<EditorTab>;

    return (
        tab.kind === 'terminal' &&
        typeof tab.id === 'string' &&
        typeof tab.title === 'string' &&
        (tab.workspacePath === undefined || typeof tab.workspacePath === 'string')
    );
}

function restoreTerminals(): Pick<AppState, 'tabs' | 'activeTabId' | 'activeSessionId'> {
    try {
        const saved = JSON.parse(sessionStorage.getItem(TERMINALS_KEY) ?? '{}') as Partial<
            Pick<AppState, 'tabs' | 'activeTabId' | 'activeSessionId'>
        > | null;
        const tabs = Array.isArray(saved?.tabs) ? saved.tabs.filter(isSavedTerminal) : [];

        return {
            tabs,
            activeTabId: tabs.some(({ id }) => id === saved?.activeTabId) ? saved?.activeTabId : undefined,
            activeSessionId:
                tabs.length && typeof saved?.activeSessionId === 'string' ? saved.activeSessionId : undefined,
        };
    } catch {
        return { tabs: [] };
    }
}

export function persistTerminals({ tabs, activeTabId, activeSessionId }: AppState): void {
    try {
        const terminals = tabs.filter(({ kind }) => kind === 'terminal');

        if (terminals.length) {
            sessionStorage.setItem(TERMINALS_KEY, JSON.stringify({ tabs: terminals, activeTabId, activeSessionId }));
        } else {
            sessionStorage.removeItem(TERMINALS_KEY);
        }
    } catch {
        // The terminal still works when browser storage is unavailable.
    }
}

function readJson<T>(key: string): Partial<T> {
    try {
        return JSON.parse(localStorage.getItem(key) ?? '{}') as Partial<T>;
    } catch {
        return {};
    }
}

export function loadTheme(): string {
    return localStorage.getItem(THEME_KEY) ?? 'cyan';
}

export function saveTheme(theme: string): void {
    localStorage.setItem(THEME_KEY, theme);
    document.documentElement.dataset.theme = theme;
}

export function initialState(): AppState {
    const layout = readJson<Pick<AppState, 'sidebarOpen' | 'secondaryOpen'>>(LAYOUT_KEY);
    const { workspacePath } = readJson<SessionDraft>(DRAFT_KEY);

    return {
        phase: 'waiting-runtime',
        runtime: null,
        settings: null,
        workspaces: [],
        sessions: [],
        sessionActions: new Map(),
        draft: { workspacePath },
        models: [],
        modelRouters: [],
        classifierModels: [],
        modes: [],
        customizations: null,
        automations: [],
        ...restoreTerminals(),
        sidebarOpen: layout.sidebarOpen ?? true,
        secondaryOpen: layout.secondaryOpen ?? true,
        fileRevision: 0,
        gitStatus: null,
        gitWorkspacePath: undefined,
        sessionEdits: [],
        toasts: [],
        dialogs: [],
        promptDrafts: new Map(),
        toolDrafts: new Map(),
        contextDrafts: new Map(),
        contextCollections: new Map(),
        composerSubmissions: new Map(),
        commandProgress: new Map(),
        eventStream: 'connecting',
        busy: null,
    };
}

export function persistLayout(state: AppState): void {
    localStorage.setItem(
        LAYOUT_KEY,
        JSON.stringify({ sidebarOpen: state.sidebarOpen, secondaryOpen: state.secondaryOpen }),
    );
}

export function persistDraft({ workspacePath }: SessionDraft): void {
    localStorage.setItem(DRAFT_KEY, JSON.stringify({ workspacePath }));
}

/** The Mastra controller key that serves a session's workspace. */
export function controllerIdFor(state: AppState, workspacePath: string | undefined): string {
    if (workspacePath === undefined) {
        return CONTROLLER_KEY_QUICK;
    }

    return state.workspaces.find((workspace) => workspace.path === workspacePath)?.controllerId ?? CONTROLLER_KEY_QUICK;
}

export function workspaceName(path: string): string {
    return path.slice(path.lastIndexOf('/') + 1) || path;
}

export function workspaceHome(path: string, home: string | undefined): string {
    return home && path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;
}
