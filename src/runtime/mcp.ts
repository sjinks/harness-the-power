import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { ToolsInput } from '@mastra/core/agent';
import { MCPClient, MCPOAuthClientProvider, type MastraMCPServerDefinition, type OAuthStorage } from '@mastra/mcp';
import type { Readable } from 'node:stream';
import type { McpServerConfig } from './mcp-config.js';
import type { McpServerInfo } from '../shared/protocol.js';
import type { Logger } from './log.js';

const CONNECT_TIMEOUT_MS = 30_000;
const AUTH_TIMEOUT_MS = 5 * 60_000;
const MAX_ERROR_LENGTH = 600;

interface ServerEntry {
    key: string;
    workspacePath: string | undefined;
    config: McpServerConfig;
    info: McpServerInfo;
    client?: MCPClient;
    tools: ToolsInput;
}

export interface McpConnection {
    tools: ToolsInput;
    servers: McpServerInfo[];
}

/** Keeps OAuth tokens for one MCP server in a JSON file under the data directory. */
class FileOAuthStorage implements OAuthStorage {
    readonly #file: string;
    #cache: Record<string, string> | undefined;

    constructor(file: string) {
        this.#file = file;
    }

    #load(): Record<string, string> {
        this.#cache ??= (() => {
            try {
                return JSON.parse(readFileSync(this.#file, 'utf8')) as Record<string, string>;
            } catch {
                return {};
            }
        })();
        return this.#cache;
    }

    #save(): void {
        mkdirSync(dirname(this.#file), { recursive: true });
        const temporary = `${this.#file}.tmp`;
        writeFileSync(temporary, JSON.stringify(this.#cache), { mode: 0o600 });
        renameSync(temporary, this.#file);
    }

    get(key: string): string | undefined {
        return this.#load()[key];
    }

    set(key: string, value: string): void {
        this.#load()[key] = value;
        this.#save();
    }

    delete(key: string): void {
        Reflect.deleteProperty(this.#load(), key);
        this.#save();
    }
}

/** An error's message without its stack trace, which only names frames inside the MCP client. */
function describeError(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    const cause =
        error instanceof Error && 'cause' in error && error.cause instanceof Error ? `: ${error.cause.message}` : '';
    const text = `${message}${cause}`
        .split('\n')
        .filter((line) => !/^\s*at\b/.test(line))
        .join('\n')
        .replaceAll('SdkError: ', '')
        .trim();
    return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH)}…` : text;
}

/** The next piece the stream buffered. `read` is typed loosely, so its result is given its real type here. */
function readChunk(stream: Readable): string | Buffer | null {
    return stream.read() as string | Buffer | null;
}

/** What a server process wrote to its standard error before it exited, which usually says why. */
function readStderr(stream: Readable | null | undefined): string {
    if (!stream) {
        return '';
    }
    let text = '';
    try {
        for (;;) {
            const chunk = readChunk(stream);
            if (chunk === null) {
                break;
            }
            text += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        }
    } catch {
        return '';
    }
    text = text.trim();
    return text.length > MAX_ERROR_LENGTH ? `…${text.slice(-MAX_ERROR_LENGTH)}` : text;
}

function fileKey(workspacePath: string | undefined, name: string): string {
    return `${workspacePath ?? 'user'}::${name}`.replace(/[^a-zA-Z0-9_.-]+/g, '_');
}

/**
 * Connects configured MCP servers through `@mastra/mcp`, tracks their status for the UI, and exposes their tools to agents.
 * Each server gets its own client so a failing or slow server never blocks the others.
 */
export class McpManager {
    readonly #entries = new Map<string, ServerEntry>();
    readonly #listeners = new Set<(workspacePath: string | undefined, servers: McpServerInfo[]) => void>();
    readonly #toolListeners = new Set<(workspacePath: string | undefined) => void>();
    readonly #oauthRedirectUrl: string;
    readonly #tokenDir: string;
    readonly #onAuthUrl: (url: string) => void;
    readonly #appVersion: string;

    constructor(options: {
        oauthRedirectUrl: string;
        tokenDir: string;
        onAuthUrl: (url: string) => void;
        appVersion: string;
    }) {
        this.#oauthRedirectUrl = options.oauthRedirectUrl;
        this.#tokenDir = options.tokenDir;
        this.#onAuthUrl = options.onAuthUrl;
        this.#appVersion = options.appVersion;
    }

    onStatus(listener: (workspacePath: string | undefined, servers: McpServerInfo[]) => void): () => void {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }

    /** Fires when a server starts or stops exposing tools, e.g. after an OAuth sign-in, so agents can pick them up. */
    onToolsChanged(listener: (workspacePath: string | undefined) => void): () => void {
        this.#toolListeners.add(listener);
        return () => this.#toolListeners.delete(listener);
    }

    #notifyToolsChanged(workspacePath: string | undefined): void {
        for (const listener of this.#toolListeners) {
            try {
                listener(workspacePath);
            } catch (error) {
                console.error('MCP tool-change listener failed', error);
            }
        }
    }

    /** Aggregated tools of every connected server of a workspace. */
    toolsOf(workspacePath: string | undefined): ToolsInput {
        const tools: ToolsInput = {};
        for (const entry of this.#entries.values()) {
            if (entry.workspacePath === workspacePath) {
                Object.assign(tools, entry.tools);
            }
        }
        return tools;
    }

    #notify(workspacePath: string | undefined): void {
        const servers = this.statuses(workspacePath);
        for (const listener of this.#listeners) {
            listener(workspacePath, servers);
        }
    }

    statuses(workspacePath: string | undefined): McpServerInfo[] {
        return [...this.#entries.values()]
            .filter((entry) => entry.workspacePath === workspacePath)
            .map((entry) => structuredClone(entry.info));
    }

    toolNames(workspacePath: string | undefined): Set<string> {
        const names = new Set<string>();
        for (const entry of this.#entries.values()) {
            if (entry.workspacePath === workspacePath) {
                for (const tool of Object.keys(entry.tools)) {
                    names.add(tool);
                }
            }
        }
        return names;
    }

    async disconnect(workspacePath: string | undefined): Promise<void> {
        for (const [key, entry] of this.#entries) {
            if (entry.workspacePath !== workspacePath) {
                continue;
            }
            this.#entries.delete(key);
            if (entry.client) {
                entry.info.status = 'stopped';
                await entry.client.disconnect().catch(() => undefined);
            }
        }
    }

    #definition(entry: ServerEntry): MastraMCPServerDefinition {
        const { config } = entry;
        if (config.transport === 'stdio') {
            // As in VS Code, a server defined in a workspace starts in the workspace folder, so the scripts its
            // command line names resolve there.
            const directory =
                config.cwd ?? (config.scope === 'workspace' && entry.workspacePath ? entry.workspacePath : undefined);
            const command =
                directory && !isAbsolute(config.command!) && config.command!.includes(sep)
                    ? resolve(directory, config.command!)
                    : config.command!;
            return { command, args: config.args ?? [], env: config.env ?? {}, cwd: directory };
        }
        const definition: MastraMCPServerDefinition = {
            url: new URL(config.url!),
            requestInit: { headers: config.headers ?? {} },
        };
        if (config.transport === 'sse') {
            definition.protocolVersion = 'legacy';
        }
        if (config.oauthClientId || config.clientMetadataUrl) {
            definition.authProvider = new MCPOAuthClientProvider({
                redirectUrl: this.#oauthRedirectUrl,
                clientMetadata: {
                    redirect_uris: [this.#oauthRedirectUrl],
                    client_name: 'Harness the Power',
                    grant_types: ['authorization_code', 'refresh_token'],
                    response_types: ['code'],
                },
                clientInformation: config.oauthClientId ? { client_id: config.oauthClientId } : undefined,
                clientMetadataUrl: config.clientMetadataUrl,
                storage: new FileOAuthStorage(
                    join(this.#tokenDir, `${fileKey(entry.workspacePath, config.name)}.json`),
                ),
                onRedirectToAuthorization: (url) => this.#onAuthUrl(url.toString()),
            });
        }
        return definition;
    }

    async #connect(entry: ServerEntry, log: Logger): Promise<void> {
        const { config, info } = entry;
        if (!config.enabled) {
            return;
        }
        info.status = 'connecting';
        delete info.error;
        const client = new MCPClient({
            id: entry.key,
            servers: { [config.name]: this.#definition(entry) },
            timeout: CONNECT_TIMEOUT_MS,
            registerProcessHooks: false,
            clientInfo: { name: 'harness-the-power', version: this.#appVersion },
        });
        entry.client = client;
        try {
            await McpManager.#refreshTools(entry);
            info.status = 'connected';
        } catch (error) {
            if (config.transport !== 'stdio' && client.getServerAuthState(config.name) === 'needs-auth') {
                info.status = 'needs-auth';
                info.error = 'This server requires you to sign in';
                return;
            }
            info.status = 'error';
            info.error = [describeError(error), readStderr(client.getServerStderr(config.name) as Readable | null)]
                .filter(Boolean)
                .join('\n');
            log.warn('MCP server failed to connect', { server: config.name, error: info.error });
            entry.client = undefined;
            entry.tools = {};
            await client.disconnect().catch(() => undefined);
        }
    }

    static async #refreshTools(entry: ServerEntry): Promise<void> {
        // `listTools` alone answers with an empty list for a server it could not reach, which would pass for a server without tools.
        const { tools: all, errors } = await entry.client!.listToolsWithErrors();
        if (errors[entry.config.name]) {
            throw new Error(errors[entry.config.name]);
        }
        const allowed =
            entry.config.tools === '*'
                ? undefined
                : new Set(entry.config.tools.map((tool) => `${entry.config.name}_${tool}`));
        const tools: ToolsInput = {};
        for (const [key, tool] of Object.entries(all)) {
            if (!allowed || allowed.has(key)) {
                tools[key] = tool;
            }
        }
        entry.tools = tools;
        entry.info.tools = Object.keys(tools).map((key) => key.slice(entry.config.name.length + 1));
    }

    /** Connects every configured server of a workspace, replacing any previous connections. */
    async connect(workspacePath: string | undefined, configs: McpServerConfig[], log: Logger): Promise<McpConnection> {
        await this.disconnect(workspacePath);
        const entries = configs.map((config) => {
            const entry: ServerEntry = {
                key: fileKey(workspacePath, config.name),
                workspacePath,
                config,
                tools: {},
                info: {
                    name: config.name,
                    scope: config.scope,
                    sourceFile: config.sourceFile,
                    transport: config.transport,
                    enabled: config.enabled,
                    command: config.command,
                    args: config.args,
                    url: config.url,
                    status: 'stopped',
                    tools: [],
                    error: config.error,
                },
            };
            this.#entries.set(entry.key, entry);
            return entry;
        });
        this.#notify(workspacePath);
        await Promise.all(entries.map((entry) => this.#connect(entry, log)));
        this.#notify(workspacePath);
        return {
            tools: Object.assign({}, ...entries.map((entry) => entry.tools)) as ToolsInput,
            servers: this.statuses(workspacePath),
        };
    }

    /** Runs the browser-based OAuth flow for a server. Resolves once the browser returned; the route calling it must not block on that. */
    async authenticate(workspacePath: string | undefined, name: string, log: Logger): Promise<McpServerInfo> {
        const entry = [...this.#entries.values()].find(
            (candidate) => candidate.workspacePath === workspacePath && candidate.config.name === name,
        );
        if (!entry) {
            throw new Error(`MCP server "${name}" is not configured`);
        }
        if (!entry.client) {
            await this.#connect(entry, log);
        }
        if (!entry.client) {
            return structuredClone(entry.info);
        }
        try {
            const before = Object.keys(entry.tools).join('\n');
            await entry.client.authenticate(name, { timeoutMs: AUTH_TIMEOUT_MS });
            await McpManager.#refreshTools(entry);
            entry.info.status = 'connected';
            delete entry.info.error;
            if (Object.keys(entry.tools).join('\n') !== before) {
                this.#notifyToolsChanged(workspacePath);
            }
        } catch (error) {
            entry.info.status = 'error';
            entry.info.error = describeError(error);
            log.warn('MCP authorization failed', { server: name, error: entry.info.error });
        }
        this.#notify(workspacePath);
        return structuredClone(entry.info);
    }
}

/** Opens a URL in the user's default browser without waiting for it. */
export function openInBrowser(url: string): void {
    const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
    const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
    try {
        const child = spawn(command, args, { stdio: 'ignore', detached: true });
        child.on('error', () => undefined);
        child.unref();
    } catch {
        // The UI still receives the URL through the auth event.
    }
}
