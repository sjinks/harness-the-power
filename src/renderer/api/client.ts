import { MastraClient } from '@mastra/client-js';
import type { WorkflowDefinition, WorkflowRun, WorkflowRunPage, WorkflowStart } from '../../shared/workflows';
import type {
    A2aCallerInput,
    A2aConfiguration,
    A2aIssuedCaller,
    A2aPublicationInput,
    A2aSettingsView,
    A2aStatus,
} from '../../shared/a2a';
import type { FileMutationResult, FileMutationTab } from '../../shared/file-mutations';
import type { FileContextSnapshot } from '../../shared/file-context';
import type { AgentMemoryView, MemoryOwner } from '../../shared/agent-memory';
import type { RunStatusSnapshot } from '../../shared/run-status';
import type { ContextWindowSnapshot, ContextWindowUsage } from '../../shared/context-window';
import type { SessionDiagnosticBundle } from '../../shared/session-diagnostics';
import type { TelegramSettingsUpdate, TelegramSettingsView } from '../../shared/telegram';
import type { SaveModelRouterRequest } from '../../shared/model-router-schema';
import type { ModelCapabilitiesFile } from '../../shared/model-capabilities';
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
    PermissionPreset,
    PermissionRulesView,
    QueuedMessage,
    RecordedSystemMessage,
    RuntimeEvent,
    RuntimeInfo,
    ScheduleInfo,
    SessionSummary,
    WorkspaceInfo,
} from '../../shared/protocol';

export class ApiError extends Error {
    public constructor(
        message: string,
        public readonly status: number,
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

/**
 * Typed client for the harness routes (`/htp`) plus a Mastra client for the agent-controller session API.
 * Every request carries the per-launch bearer token.
 */
export class Api {
    public readonly serverUrl: string;
    public readonly mastra: MastraClient;

    public constructor(connection: RuntimeConnection) {
        this.serverUrl = connection.serverUrl;
        const headers = { Authorization: `Bearer ${connection.token}` };
        this.mastra = new MastraClient({ baseUrl: connection.serverUrl, headers, retries: 0 });
        this.#headers = headers;
    }

    readonly #headers: Record<string, string>;

    async #request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
        const response = await fetch(`${this.serverUrl}${path}`, {
            method,
            headers: this.#headers,
            body: body === undefined ? undefined : JSON.stringify(body),
            signal,
        });

        return parseJson<T>(response);
    }

    public bootstrap(): Promise<RuntimeInfo> {
        return this.#request('GET', '/htp/bootstrap');
    }

    public memoryOwners(workspacePath?: string): Promise<MemoryOwner[]> {
        return this.#request('GET', `/htp/memories/owners${query({ workspace: workspacePath })}`);
    }

    public memories(owner: string, workspacePath?: string): Promise<AgentMemoryView> {
        return this.#request('GET', `/htp/memories${query({ workspace: workspacePath, owner })}`);
    }

    public updateMemory(
        owner: string,
        key: string,
        value: string | null,
        workspacePath?: string,
    ): Promise<AgentMemoryView> {
        return this.#request('PUT', `/htp/memories${query({ workspace: workspacePath, owner })}`, { key, value });
    }

    public clearMemories(owner: string, workspacePath?: string): Promise<AgentMemoryView> {
        return this.#request('DELETE', `/htp/memories${query({ workspace: workspacePath, owner })}`);
    }

    public modelCapabilities(): Promise<ModelCapabilitiesFile> {
        return this.#request('GET', '/htp/settings/model-capabilities');
    }

    public saveModelCapabilities(text: string, expectedText: string): Promise<ModelCapabilitiesFile> {
        return this.#request('PUT', '/htp/settings/model-capabilities', { text, expectedText });
    }

    public getSettings(signal?: AbortSignal): Promise<AppSettings> {
        return this.#request('GET', '/htp/settings', undefined, signal);
    }

    public updateSettings(
        patch: Partial<AppSettings>,
        expectedTemporaryDirectory?: string,
        signal?: AbortSignal,
    ): Promise<AppSettings> {
        return this.#request('PUT', '/htp/settings', { ...patch, expectedTemporaryDirectory }, signal);
    }

    public a2aSettings(): Promise<A2aSettingsView> {
        return this.#request('GET', '/htp/a2a');
    }

    public resetA2aStorage(confirmation: string): Promise<A2aSettingsView> {
        return this.#request('POST', '/htp/a2a/reset', { confirmation });
    }

    public updateA2aSettings(settings: A2aConfiguration): Promise<A2aStatus> {
        return this.#request('PUT', '/htp/a2a', settings);
    }

    public publishA2aAgent(publication: A2aPublicationInput): Promise<A2aStatus> {
        return this.#request('POST', '/htp/a2a/publications', publication);
    }

    public unpublishA2aAgent(id: string): Promise<A2aStatus> {
        return this.#request('DELETE', `/htp/a2a/publications/${encodeURIComponent(id)}`);
    }

    public issueA2aCaller(caller: A2aCallerInput): Promise<A2aIssuedCaller> {
        return this.#request('POST', '/htp/a2a/callers', caller);
    }

    public revokeA2aCaller(id: string): Promise<A2aStatus> {
        return this.#request('DELETE', `/htp/a2a/callers/${encodeURIComponent(id)}`);
    }

    public telegramSettings(): Promise<TelegramSettingsView> {
        return this.#request('GET', '/htp/settings/telegram');
    }

    public updateTelegramSettings(settings: TelegramSettingsUpdate): Promise<TelegramSettingsView> {
        return this.#request('PUT', '/htp/settings/telegram', settings);
    }

    public telegramScratchModes(): Promise<ModeInfo[]> {
        return this.#request('POST', '/htp/settings/telegram/scratch-workspace');
    }

    public models(workspacePath?: string): Promise<ModelsResponse> {
        return this.#request('GET', `/htp/models${query({ workspace: workspacePath })}`);
    }

    public modes(workspacePath?: string): Promise<ModeInfo[]> {
        return this.#request('GET', `/htp/modes${query({ workspace: workspacePath })}`);
    }

    public modelRouters(): Promise<{ routers: ModelRouterDefinition[]; issues: Customizations['modelRouterIssues'] }> {
        return this.#request('GET', '/htp/model-routers');
    }

    public saveModelRouter(request: SaveModelRouterRequest): Promise<{ path: string }> {
        return this.#request('POST', '/htp/model-routers', request);
    }

    public classifierModels(): Promise<{ models: ClassifierModelInfo[] }> {
        return this.#request('GET', '/htp/classifier-models');
    }

    public sessionRouting(threadId: string, workspacePath?: string): Promise<SessionRouting> {
        return this.#request(
            'GET',
            `/htp/sessions/${encodeURIComponent(threadId)}/routing${query({ workspace: workspacePath })}`,
        );
    }

    public contextWindow(threadId: string, workspacePath?: string): Promise<ContextWindowUsage> {
        return this.#request(
            'GET',
            `/htp/sessions/${encodeURIComponent(threadId)}/context-window${query({ workspace: workspacePath })}`,
        );
    }

    public sessionDiagnostics(threadId: string, workspacePath?: string): Promise<SessionDiagnosticBundle> {
        return this.#request(
            'GET',
            `/htp/sessions/${encodeURIComponent(threadId)}/diagnostics${query({ workspace: workspacePath })}`,
        );
    }

    public contextSnapshot(threadId: string, workspacePath?: string): Promise<ContextWindowSnapshot> {
        return this.#request(
            'GET',
            `/htp/sessions/${encodeURIComponent(threadId)}/context${query({ workspace: workspacePath })}`,
        );
    }

    public setSelection(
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

    public runStatus(threadId: string, workspacePath?: string): Promise<RunStatusSnapshot> {
        return this.#request(
            'GET',
            `/htp/sessions/${encodeURIComponent(threadId)}/run-status${query({ workspace: workspacePath })}`,
        );
    }

    public continueSession(threadId: string, stopId: string, workspacePath?: string): Promise<void> {
        return this.#request(
            'POST',
            `/htp/sessions/${encodeURIComponent(threadId)}/continue${query({ workspace: workspacePath })}`,
            { stopId },
        );
    }

    public abortSession(threadId: string, workspacePath?: string): Promise<void> {
        return this.#request(
            'POST',
            `/htp/sessions/${encodeURIComponent(threadId)}/abort${query({ workspace: workspacePath })}`,
        );
    }

    public openWorkspace(
        path: string,
        options: { trusted?: boolean; backgroundMcp?: boolean } = {},
    ): Promise<WorkspaceInfo> {
        return this.#request('POST', '/htp/workspaces/open', { path, ...options });
    }

    public closeWorkspace(path: string): Promise<void> {
        return this.#request('POST', '/htp/workspaces/close', { path });
    }

    public trustWorkspace(path: string, trusted: boolean): Promise<WorkspaceInfo> {
        return this.#request('POST', '/htp/workspaces/trust', { path, trusted });
    }

    public refreshWorkspace(path?: string, options: { force?: boolean } = {}): Promise<{ rebuilt: boolean }> {
        return this.#request('POST', '/htp/workspaces/refresh', { path, force: options.force });
    }

    public recordModelSelection(modelId: string): Promise<void> {
        return this.#request('POST', '/htp/models/selections', { modelId });
    }

    public customizations(workspacePath?: string): Promise<Customizations> {
        return this.#request('GET', `/htp/customizations${query({ workspace: workspacePath })}`);
    }

    public setCustomizationEnabled(workspacePath: string, id: string, enabled: boolean): Promise<void> {
        return this.#request('PUT', `/htp/customizations/enabled${query({ workspace: workspacePath })}`, {
            id,
            enabled,
        });
    }

    public sessions(): Promise<SessionSummary[]> {
        return this.#request('GET', '/htp/sessions?all=1');
    }

    public createSession(request: CreateSessionRequest): Promise<SessionSummary> {
        return this.#request('POST', '/htp/sessions', request);
    }

    public resumeSession(threadId: string, workspacePath?: string): Promise<void> {
        return this.#request(
            'POST',
            `/htp/sessions/${encodeURIComponent(threadId)}/resume${query({ workspace: workspacePath })}`,
        );
    }

    public goal(threadId: string, workspacePath?: string, change?: GoalAction): Promise<ConversationGoal | null> {
        return this.#request(
            change ? 'PUT' : 'GET',
            `/htp/sessions/${encodeURIComponent(threadId)}/goal${query({ workspace: workspacePath })}`,
            change,
        );
    }

    public recordedSystemPrompt(threadId: string, workspacePath?: string): Promise<RecordedSystemMessage[]> {
        return this.#request(
            'GET',
            `/htp/sessions/${encodeURIComponent(threadId)}/system-prompt${query({ workspace: workspacePath })}`,
        );
    }

    public setPermissionPreset(
        threadId: string,
        workspacePath: string | undefined,
        preset: PermissionPreset,
    ): Promise<{ rules: PermissionRulesView; externalHostFilesApproved: boolean }> {
        return this.#request(
            'PUT',
            `/htp/sessions/${encodeURIComponent(threadId)}/permissions${query({ workspace: workspacePath })}`,
            { preset },
        );
    }

    public toggleDaybreak(threadId: string, workspacePath?: string): Promise<{ enabled: boolean; modelId: string }> {
        return this.#request(
            'POST',
            `/htp/sessions/${encodeURIComponent(threadId)}/daybreak${query({ workspace: workspacePath })}`,
        );
    }

    public compactConversation(threadId: string, workspacePath?: string): Promise<{ compacted: boolean }> {
        return this.#request(
            'POST',
            `/htp/sessions/${encodeURIComponent(threadId)}/compact${query({ workspace: workspacePath })}`,
        );
    }

    public recapConversation(threadId: string, workspacePath?: string): Promise<{ summary: string }> {
        return this.#request(
            'POST',
            `/htp/sessions/${encodeURIComponent(threadId)}/recap${query({ workspace: workspacePath })}`,
        );
    }

    public setReasoning(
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

    public setChatSandbox(threadId: string, workspacePath: string, selection: string | null): Promise<void> {
        return this.#request(
            'PUT',
            `/htp/sessions/${encodeURIComponent(threadId)}/sandbox${query({ workspace: workspacePath })}`,
            { selection },
        );
    }

    /** Renames a stored session; the server resumes it first when it is no longer live. */
    public renameSession(threadId: string, title: string, workspacePath?: string): Promise<void> {
        return this.#request(
            'PUT',
            `/htp/sessions/${encodeURIComponent(threadId)}/title${query({ workspace: workspacePath })}`,
            { title },
        );
    }

    public sendMessage(
        threadId: string,
        workspacePath: string | undefined,
        content: string,
        steer?: boolean,
        queue?: boolean,
        queuedMessageId?: string,
        disabledTools?: readonly string[],
        images?: import('../../shared/file-context').ChatImage[],
    ): Promise<void> {
        return this.#request('POST', `/htp/sessions/${encodeURIComponent(threadId)}/messages`, {
            workspacePath,
            content,
            steer,
            queue,
            queuedMessageId,
            disabledTools,
            images,
        });
    }

    public decideHandoff(
        threadId: string,
        workspacePath: string | undefined,
        runId: string,
        choice: number | null,
    ): Promise<void> {
        return this.#request(
            'POST',
            `/htp/sessions/${encodeURIComponent(threadId)}/handoff${query({ workspace: workspacePath })}`,
            { runId, choice },
        );
    }

    public cancelQueuedMessage(threadId: string, workspacePath: string | undefined, id: string): Promise<void> {
        return this.#request(
            'DELETE',
            `/htp/sessions/${encodeURIComponent(threadId)}/queued-messages/${encodeURIComponent(id)}${query({ workspace: workspacePath })}`,
        );
    }

    public queuedMessages(threadId: string, workspacePath?: string): Promise<QueuedMessage[]> {
        return this.#request(
            'GET',
            `/htp/sessions/${encodeURIComponent(threadId)}/queued-messages${query({ workspace: workspacePath })}`,
        );
    }

    public markDone(threadId: string, workspacePath: string | undefined, done: boolean): Promise<void> {
        return this.#request('POST', `/htp/sessions/${encodeURIComponent(threadId)}/done`, { workspacePath, done });
    }

    public deleteSession(threadId: string, workspacePath: string | undefined): Promise<void> {
        return this.#request(
            'DELETE',
            `/htp/sessions/${encodeURIComponent(threadId)}${query({ workspace: workspacePath })}`,
        );
    }

    public sessionEdits(threadId: string, workspacePath: string | undefined): Promise<GitFileInfo[]> {
        return this.#request(
            'GET',
            `/htp/sessions/${encodeURIComponent(threadId)}/edits${query({ workspace: workspacePath })}`,
        );
    }

    public plan(
        threadId: string,
        workspacePath: string | undefined,
        path: string,
    ): Promise<{ path: string; plan: string }> {
        return this.#request(
            'GET',
            `/htp/sessions/${encodeURIComponent(threadId)}/plan${query({ path, workspace: workspacePath })}`,
        );
    }

    public workflowDefinitions(workspace: string): Promise<WorkflowDefinition[]> {
        return this.#request('GET', `/htp/workflows${query({ workspace })}`);
    }

    public workflowRuns(workspace: string, offset = 0): Promise<WorkflowRunPage> {
        return this.#request('GET', `/htp/workflow-runs${query({ workspace, offset: String(offset) })}`);
    }

    public startWorkflow(request: WorkflowStart): Promise<WorkflowRun> {
        return this.#request('POST', '/htp/workflow-runs', request);
    }

    public cancelWorkflow(workspace: string, id: string): Promise<WorkflowRun> {
        return this.#request('POST', `/htp/workflow-runs/${encodeURIComponent(id)}/cancel${query({ workspace })}`, {});
    }

    public automations(): Promise<ScheduleInfo[]> {
        return this.#request('GET', '/htp/automations');
    }

    public createAutomation(request: CreateScheduleRequest): Promise<ScheduleInfo> {
        return this.#request('POST', '/htp/automations', request);
    }

    public automationAction(id: string, action: 'pause' | 'resume' | 'run'): Promise<void> {
        return this.#request('POST', `/htp/automations/${encodeURIComponent(id)}/${action}`, {});
    }

    public deleteAutomation(id: string): Promise<void> {
        return this.#request('DELETE', `/htp/automations/${encodeURIComponent(id)}`);
    }

    public authenticateMcp(name: string, workspacePath?: string): Promise<void> {
        return this.#request('POST', '/htp/mcp/authenticate', { workspacePath, name });
    }

    public mcpAction(name: string, action: 'start' | 'stop', workspacePath?: string): Promise<void> {
        return this.#request('POST', '/htp/mcp/lifecycle', { workspacePath, name, action });
    }

    public collectFileContext(workspacePath: string, paths: string[]): Promise<FileContextSnapshot> {
        return this.#request('POST', `/htp/fs/context${query({ workspace: workspacePath })}`, { paths });
    }

    public listDirectory(path: string, followSymlinks?: boolean): Promise<FileEntryInfo[]> {
        return this.#request('GET', `/htp/fs/tree${query({ path, followSymlinks })}`);
    }

    public readFile(path: string): Promise<FileContent> {
        return this.#request('GET', `/htp/fs/read${query({ path })}`);
    }

    /** Whether a file or folder is there. Unlike a read of a missing file, this is no failed request. */
    public async pathExists(path: string): Promise<boolean> {
        return (await this.#request<{ exists: boolean }>('GET', `/htp/fs/exists${query({ path })}`)).exists;
    }

    public writeFile(path: string, content: string): Promise<void> {
        return this.#request('PUT', '/htp/fs/write', { path, content });
    }

    public createEntry(
        path: string,
        type: 'file' | 'directory',
        content?: string,
        createParents?: boolean,
    ): Promise<void> {
        return this.#request('POST', '/htp/fs/create', { path, type, content, createParents });
    }

    public deleteEntry(path: string, tabs?: FileMutationTab[]): Promise<Partial<FileMutationResult> | undefined> {
        return this.#request('POST', '/htp/fs/delete', { path, tabs });
    }

    public renameEntry(
        path: string,
        newPath: string,
        tabs?: FileMutationTab[],
    ): Promise<Partial<FileMutationResult> | undefined> {
        return this.#request('POST', '/htp/fs/rename', { path, newPath, tabs });
    }

    public gitStatus(workspacePath: string): Promise<GitStatus> {
        return this.#request('GET', `/htp/git/status${query({ workspace: workspacePath })}`);
    }

    public gitDiff(workspacePath: string, path: string, staged = false): Promise<GitDiff> {
        return this.#request(
            'GET',
            `/htp/git/diff${query({ workspace: workspacePath, path, staged: staged ? '1' : undefined })}`,
        );
    }

    public lsp(query: LspQuery): Promise<LspQueryResult> {
        return this.#request('POST', '/htp/lsp/query', query);
    }

    /** Subscribes to runtime events, reconnecting with backoff when the stream drops. */
    public events(onEvent: (event: RuntimeEvent) => void, onStatus?: (connected: boolean) => void): () => void {
        const lifetime = new AbortController();
        const closed = (): boolean => lifetime.signal.aborted;
        let controller: AbortController | undefined;
        let retryDelay = 500;
        const connect = async (): Promise<void> => {
            for (;;) {
                if (closed()) {
                    return;
                }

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
                    if (closed() || controller.signal.aborted) {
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
            lifetime.abort();
            controller?.abort();
        };
    }
}
