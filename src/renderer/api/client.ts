import { MastraClient } from '@mastra/client-js';
import type { FileMutationResult, FileMutationTab } from '../../shared/file-mutations';
import type { FileContextSnapshot } from '../../shared/file-context';
import type { AgentMemoryView, MemoryOwner } from '../../shared/agent-memory';
import type { RunStatusSnapshot } from '../../shared/run-status';
import type { ContextWindowSnapshot, ContextWindowUsage } from '../../shared/context-window';
import type { SessionDiagnosticBundle } from '../../shared/session-diagnostics';
import type { TelegramSettingsUpdate, TelegramSettingsView } from '../../shared/telegram';
import type { SaveModelRouterRequest } from '../../shared/model-router-schema';
import type { ModelRouterDecision, ModelRouterDefinition, ModelSelection } from '../../shared/model-router';
import type {
    AppSettings,
    ConversationGoal,
    CreateScheduleRequest,
    CreateSessionRequest,
    Customizations,
    FileContent,
    FileEntryInfo,
    GitDiff,
    GitFileInfo,
    GitStatus,
    GoalAction,
    LspQuery,
    LspQueryResult,
    ModeInfo,
    ModelInfo,
    RecordedSystemMessage,
    RuntimeEvent,
    RuntimeInfo,
    ScheduleInfo,
    SessionSummary,
    WorkspaceInfo,
} from '../../shared/protocol';

export class ApiError extends Error {
    constructor(
        message: string,
        readonly status: number,
    ) {
        super(message);
    }
}

export interface ModelsResponse {
    models: ModelInfo[];
    defaultModelId?: string;
    modes: ModeInfo[];
    generation: number;
}

export interface ClassifierModelInfo {
    id: string;
    displayName: string;
    configured: boolean;
}

export interface SessionRouting {
    selection?: ModelSelection;
    decision?: ModelRouterDecision;
    turns: { messageId: string; decision: ModelRouterDecision }[];
}

export interface RuntimeConnection {
    serverUrl: string;
    token: string;
}

/** The JSON body of a response, or `undefined` when there is none or it is not JSON. */
function parseBody(text: string): unknown {
    if (!text) {
        return undefined;
    }
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

async function parseJson<T>(response: Response): Promise<T> {
    const parsed = parseBody(await response.text());
    if (!response.ok) {
        const message =
            parsed && typeof parsed === 'object' && typeof (parsed as { error?: unknown }).error === 'string'
                ? (parsed as { error: string }).error
                : `${response.status} ${response.statusText}`;
        throw new ApiError(message, response.status);
    }
    return parsed as T;
}

/**
 * Typed client for the harness routes (`/htp`) plus a Mastra client for the agent-controller session API.
 * Every request carries the per-launch bearer token.
 */
export class Api {
    readonly serverUrl: string;
    readonly mastra: MastraClient;

    constructor(connection: RuntimeConnection) {
        this.serverUrl = connection.serverUrl;
        const headers = { Authorization: `Bearer ${connection.token}` };
        this.mastra = new MastraClient({ baseUrl: connection.serverUrl, headers, retries: 0 });
        this.#headers = headers;
    }

    readonly #headers: Record<string, string>;

    async #request<T>(method: string, path: string, body?: unknown): Promise<T> {
        const response = await fetch(`${this.serverUrl}${path}`, {
            method,
            headers: this.#headers,
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return parseJson<T>(response);
    }

    bootstrap(): Promise<RuntimeInfo> {
        return this.#request('GET', '/htp/bootstrap');
    }

    memoryOwners(workspacePath?: string): Promise<MemoryOwner[]> {
        return this.#request('GET', `/htp/memories/owners${query({ workspace: workspacePath })}`);
    }

    memories(owner: string, workspacePath?: string): Promise<AgentMemoryView> {
        return this.#request('GET', `/htp/memories${query({ workspace: workspacePath, owner })}`);
    }

    updateMemory(owner: string, key: string, value: string | null, workspacePath?: string): Promise<AgentMemoryView> {
        return this.#request('PUT', `/htp/memories${query({ workspace: workspacePath, owner })}`, { key, value });
    }

    clearMemories(owner: string, workspacePath?: string): Promise<AgentMemoryView> {
        return this.#request('DELETE', `/htp/memories${query({ workspace: workspacePath, owner })}`);
    }

    getSettings(): Promise<AppSettings> {
        return this.#request('GET', '/htp/settings');
    }

    updateSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
        return this.#request('PUT', '/htp/settings', patch);
    }

    telegramSettings(): Promise<TelegramSettingsView> {
        return this.#request('GET', '/htp/settings/telegram');
    }

    updateTelegramSettings(settings: TelegramSettingsUpdate): Promise<TelegramSettingsView> {
        return this.#request('PUT', '/htp/settings/telegram', settings);
    }

    telegramScratchModes(): Promise<ModeInfo[]> {
        return this.#request('POST', '/htp/settings/telegram/scratch-workspace');
    }

    models(workspacePath?: string): Promise<ModelsResponse> {
        return this.#request('GET', `/htp/models${query({ workspace: workspacePath })}`);
    }

    modelRouters(): Promise<{ routers: ModelRouterDefinition[]; issues: Customizations['modelRouterIssues'] }> {
        return this.#request('GET', '/htp/model-routers');
    }

    saveModelRouter(request: SaveModelRouterRequest): Promise<{ path: string }> {
        return this.#request('POST', '/htp/model-routers', request);
    }

    classifierModels(): Promise<{ models: ClassifierModelInfo[] }> {
        return this.#request('GET', '/htp/classifier-models');
    }

    sessionRouting(threadId: string, workspacePath?: string): Promise<SessionRouting> {
        return this.#request(
            'GET',
            `/htp/sessions/${encodeURIComponent(threadId)}/routing${query({ workspace: workspacePath })}`,
        );
    }

    contextWindow(threadId: string, workspacePath?: string): Promise<ContextWindowUsage> {
        return this.#request(
            'GET',
            `/htp/sessions/${encodeURIComponent(threadId)}/context-window${query({ workspace: workspacePath })}`,
        );
    }

    sessionDiagnostics(threadId: string, workspacePath?: string): Promise<SessionDiagnosticBundle> {
        return this.#request(
            'GET',
            `/htp/sessions/${encodeURIComponent(threadId)}/diagnostics${query({ workspace: workspacePath })}`,
        );
    }

    contextSnapshot(threadId: string, workspacePath?: string): Promise<ContextWindowSnapshot> {
        return this.#request(
            'GET',
            `/htp/sessions/${encodeURIComponent(threadId)}/context${query({ workspace: workspacePath })}`,
        );
    }

    setSelection(
        threadId: string,
        selection: ModelSelection,
        workspacePath?: string,
        implicit?: boolean,
    ): Promise<{ ok: true }> {
        return this.#request(
            'PUT',
            `/htp/sessions/${encodeURIComponent(threadId)}/selection${query({ workspace: workspacePath })}`,
            { selection, workspacePath, implicit },
        );
    }

    runStatus(threadId: string, workspacePath?: string): Promise<RunStatusSnapshot> {
        return this.#request(
            'GET',
            `/htp/sessions/${encodeURIComponent(threadId)}/run-status${query({ workspace: workspacePath })}`,
        );
    }

    continueSession(threadId: string, stopId: string, workspacePath?: string): Promise<void> {
        return this.#request(
            'POST',
            `/htp/sessions/${encodeURIComponent(threadId)}/continue${query({ workspace: workspacePath })}`,
            { stopId },
        );
    }

    abortSession(threadId: string, workspacePath?: string): Promise<void> {
        return this.#request(
            'POST',
            `/htp/sessions/${encodeURIComponent(threadId)}/abort${query({ workspace: workspacePath })}`,
        );
    }

    openWorkspace(path: string, options: { trusted?: boolean; backgroundMcp?: boolean } = {}): Promise<WorkspaceInfo> {
        return this.#request('POST', '/htp/workspaces/open', { path, ...options });
    }

    closeWorkspace(path: string): Promise<void> {
        return this.#request('POST', '/htp/workspaces/close', { path });
    }

    trustWorkspace(path: string, trusted: boolean): Promise<WorkspaceInfo> {
        return this.#request('POST', '/htp/workspaces/trust', { path, trusted });
    }

    refreshWorkspace(path?: string, options: { force?: boolean } = {}): Promise<{ rebuilt: boolean }> {
        return this.#request('POST', '/htp/workspaces/refresh', { path, force: options.force });
    }

    recordModelSelection(modelId: string): Promise<void> {
        return this.#request('POST', '/htp/models/selections', { modelId });
    }

    customizations(workspacePath?: string): Promise<Customizations> {
        return this.#request('GET', `/htp/customizations${query({ workspace: workspacePath })}`);
    }

    setCustomizationEnabled(workspacePath: string, id: string, enabled: boolean): Promise<void> {
        return this.#request('PUT', `/htp/customizations/enabled${query({ workspace: workspacePath })}`, {
            id,
            enabled,
        });
    }

    sessions(): Promise<SessionSummary[]> {
        return this.#request('GET', '/htp/sessions?all=1');
    }

    createSession(request: CreateSessionRequest): Promise<SessionSummary> {
        return this.#request('POST', '/htp/sessions', request);
    }

    resumeSession(threadId: string, workspacePath?: string): Promise<void> {
        return this.#request(
            'POST',
            `/htp/sessions/${encodeURIComponent(threadId)}/resume${query({ workspace: workspacePath })}`,
        );
    }

    goal(threadId: string, workspacePath?: string, change?: GoalAction): Promise<ConversationGoal | null> {
        return this.#request(
            change ? 'PUT' : 'GET',
            `/htp/sessions/${encodeURIComponent(threadId)}/goal${query({ workspace: workspacePath })}`,
            change,
        );
    }

    recordedSystemPrompt(threadId: string, workspacePath?: string): Promise<RecordedSystemMessage[]> {
        return this.#request(
            'GET',
            `/htp/sessions/${encodeURIComponent(threadId)}/system-prompt${query({ workspace: workspacePath })}`,
        );
    }

    toggleDaybreak(threadId: string, workspacePath?: string): Promise<{ enabled: boolean; modelId: string }> {
        return this.#request(
            'POST',
            `/htp/sessions/${encodeURIComponent(threadId)}/daybreak${query({ workspace: workspacePath })}`,
        );
    }

    compactConversation(threadId: string, workspacePath?: string): Promise<{ compacted: boolean }> {
        return this.#request(
            'POST',
            `/htp/sessions/${encodeURIComponent(threadId)}/compact${query({ workspace: workspacePath })}`,
        );
    }

    recapConversation(threadId: string, workspacePath?: string): Promise<{ summary: string }> {
        return this.#request(
            'POST',
            `/htp/sessions/${encodeURIComponent(threadId)}/recap${query({ workspace: workspacePath })}`,
        );
    }

    setReasoning(
        threadId: string,
        workspacePath: string | undefined,
        modelId: string,
        effort: string | null,
    ): Promise<void> {
        return this.#request(
            'PUT',
            `/htp/sessions/${encodeURIComponent(threadId)}/reasoning${query({ workspace: workspacePath })}`,
            { modelId, effort },
        );
    }

    /** Renames a stored session; the server resumes it first when it is no longer live. */
    async renameSession(controllerId: string, threadId: string, title: string): Promise<void> {
        await this.mastra.getAgentController(controllerId).session(threadId).renameThread(threadId, title);
    }

    sendMessage(
        threadId: string,
        workspacePath: string | undefined,
        content: string,
        steer?: boolean,
        queue?: boolean,
    ): Promise<void> {
        return this.#request('POST', `/htp/sessions/${encodeURIComponent(threadId)}/messages`, {
            workspacePath,
            content,
            steer,
            queue,
        });
    }

    markDone(threadId: string, workspacePath: string | undefined, done: boolean): Promise<void> {
        return this.#request('POST', `/htp/sessions/${encodeURIComponent(threadId)}/done`, { workspacePath, done });
    }

    deleteSession(threadId: string, workspacePath: string | undefined): Promise<void> {
        return this.#request(
            'DELETE',
            `/htp/sessions/${encodeURIComponent(threadId)}${query({ workspace: workspacePath })}`,
        );
    }

    sessionEdits(threadId: string, workspacePath: string | undefined): Promise<GitFileInfo[]> {
        return this.#request(
            'GET',
            `/htp/sessions/${encodeURIComponent(threadId)}/edits${query({ workspace: workspacePath })}`,
        );
    }

    plan(threadId: string, workspacePath: string | undefined, path: string): Promise<{ path: string; plan: string }> {
        return this.#request(
            'GET',
            `/htp/sessions/${encodeURIComponent(threadId)}/plan${query({ path, workspace: workspacePath })}`,
        );
    }

    automations(): Promise<ScheduleInfo[]> {
        return this.#request('GET', '/htp/automations');
    }

    createAutomation(request: CreateScheduleRequest): Promise<ScheduleInfo> {
        return this.#request('POST', '/htp/automations', request);
    }

    automationAction(id: string, action: 'pause' | 'resume' | 'run'): Promise<void> {
        return this.#request('POST', `/htp/automations/${encodeURIComponent(id)}/${action}`, {});
    }

    deleteAutomation(id: string): Promise<void> {
        return this.#request('DELETE', `/htp/automations/${encodeURIComponent(id)}`);
    }

    authenticateMcp(name: string, workspacePath?: string): Promise<void> {
        return this.#request('POST', '/htp/mcp/authenticate', { workspacePath, name });
    }

    mcpAction(name: string, action: 'start' | 'stop', workspacePath?: string): Promise<void> {
        return this.#request('POST', '/htp/mcp/lifecycle', { workspacePath, name, action });
    }

    collectFileContext(workspacePath: string, paths: string[]): Promise<FileContextSnapshot> {
        return this.#request('POST', `/htp/fs/context${query({ workspace: workspacePath })}`, { paths });
    }

    listDirectory(path: string, followSymlinks?: boolean): Promise<FileEntryInfo[]> {
        return this.#request('GET', `/htp/fs/tree${query({ path, followSymlinks })}`);
    }

    readFile(path: string): Promise<FileContent> {
        return this.#request('GET', `/htp/fs/read${query({ path })}`);
    }

    /** Whether a file or folder is there. Unlike a read of a missing file, this is no failed request. */
    async pathExists(path: string): Promise<boolean> {
        return (await this.#request<{ exists: boolean }>('GET', `/htp/fs/exists${query({ path })}`)).exists;
    }

    writeFile(path: string, content: string): Promise<void> {
        return this.#request('PUT', '/htp/fs/write', { path, content });
    }

    createEntry(path: string, type: 'file' | 'directory', content?: string, createParents?: boolean): Promise<void> {
        return this.#request('POST', '/htp/fs/create', { path, type, content, createParents });
    }

    deleteEntry(path: string, tabs?: FileMutationTab[]): Promise<FileMutationResult> {
        return this.#request('POST', '/htp/fs/delete', { path, tabs });
    }

    renameEntry(path: string, newPath: string, tabs?: FileMutationTab[]): Promise<FileMutationResult> {
        return this.#request('POST', '/htp/fs/rename', { path, newPath, tabs });
    }

    gitStatus(workspacePath: string): Promise<GitStatus> {
        return this.#request('GET', `/htp/git/status${query({ workspace: workspacePath })}`);
    }

    gitDiff(workspacePath: string, path: string, staged = false): Promise<GitDiff> {
        return this.#request(
            'GET',
            `/htp/git/diff${query({ workspace: workspacePath, path, staged: staged ? '1' : undefined })}`,
        );
    }

    lsp(query: LspQuery): Promise<LspQueryResult> {
        return this.#request('POST', '/htp/lsp/query', query);
    }

    /** Subscribes to runtime events, reconnecting with backoff when the stream drops. */
    events(onEvent: (event: RuntimeEvent) => void, onStatus?: (connected: boolean) => void): () => void {
        let closed = false;
        let controller: AbortController | undefined;
        let retryDelay = 500;
        const connect = async (): Promise<void> => {
            while (!closed) {
                controller = new AbortController();
                try {
                    const response = await fetch(`${this.serverUrl}/htp/events`, {
                        headers: this.#headers,
                        signal: controller.signal,
                    });
                    if (!response.ok || !response.body) {
                        throw new Error(`Event stream failed: ${response.status}`);
                    }
                    retryDelay = 500;
                    onStatus?.(true);
                    await pump(response.body, onEvent);
                } catch (error) {
                    if (closed || controller.signal.aborted) {
                        return;
                    }
                    onStatus?.(false);
                    console.warn('Runtime event stream dropped; reconnecting', error);
                }
                onStatus?.(false);
                const delay = retryDelay;
                await new Promise<void>((resolve) => {
                    setTimeout(resolve, delay);
                });
                retryDelay = Math.min(retryDelay * 2, 15_000);
            }
        };
        void connect();
        return () => {
            closed = true;
            controller?.abort();
        };
    }
}

async function pump(body: ReadableStream<Uint8Array>, onEvent: (event: RuntimeEvent) => void): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
        const { value, done } = await reader.read();
        if (done) {
            return;
        }
        buffer += decoder.decode(value, { stream: true });
        let index: number;
        while ((index = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, index).trim();
            buffer = buffer.slice(index + 1);
            if (!line.startsWith('data:')) {
                continue;
            }
            try {
                onEvent(JSON.parse(line.slice(5).trim()) as RuntimeEvent);
            } catch {
                // Ignore malformed frames; the next event restores the view.
            }
        }
    }
}

function query(params: Record<string, string | boolean | undefined>): string {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== '') {
            search.set(key, String(value));
        }
    }
    const text = search.toString();
    return text ? `?${text}` : '';
}
