import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { ToolsInput } from '@mastra/core/agent';
import { MCPClient, type MastraMCPServerDefinition, type OAuthStorage } from '@mastra/mcp';
import { extractWWWAuthenticateParams } from '@modelcontextprotocol/client';
import type { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import type { McpServerConfig } from './mcp-config.js';
import type { McpSkillServer } from './mcp-skills.js';
import {
    type McpOAuthChallenge,
    authorizeMcp,
    createOAuthProvider,
    isOAuthUrl,
    readOAuthRegistration,
} from './mcp-oauth.js';
import type { McpServerInfo } from '../shared/protocol.js';
import type { Logger } from './log.js';
import { RouteError } from './util.js';

const CONNECT_TIMEOUT_MS = 30_000;
const MAX_ERROR_LENGTH = 600;

interface ServerEntry {
    key: string;
    workspacePath: string | undefined;
    config: McpServerConfig;
    info: McpServerInfo;
    client?: MCPClient;
    connectionId?: string;
    closing?: Promise<void>;
    operation?: AbortController;
    challenge?: McpOAuthChallenge;
    tools: ToolsInput;
}

export interface McpConnection {
    tools: ToolsInput;
    servers: McpServerInfo[];
}

/** Keeps OAuth tokens for one MCP server in a JSON file under the data directory. */
class FileOAuthStorage implements OAuthStorage {
    readonly #file: string;

    public constructor(file: string) {
        this.#file = file;
    }

    static #load(file: string): Record<string, string> {
        try {
            const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));

            return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                ? (parsed as Record<string, string>)
                : {};
        } catch {
            return {};
        }
    }

    #save(values: Record<string, string>): void {
        mkdirSync(dirname(this.#file), { recursive: true });
        const temporary = `${this.#file}.tmp`;
        writeFileSync(temporary, JSON.stringify(values), { mode: 0o600 });
        renameSync(temporary, this.#file);
    }

    /** Promote a prior workspace's global-server credentials once, without changing older files. */
    public migrateFrom(files: () => readonly string[]): void {
        if (existsSync(this.#file)) {
            return;
        }

        const candidates = files()
            .map((file) => ({ file, modified: statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? -1 }))
            .filter(({ modified }) => modified >= 0)
            .sort((left, right) => right.modified - left.modified);

        for (const { file } of candidates) {
            const stored = FileOAuthStorage.#load(file);

            if (typeof stored.tokens === 'string') {
                this.#save(stored);

                return;
            }
        }
    }

    public get(key: string): string | undefined {
        return FileOAuthStorage.#load(this.#file)[key];
    }

    public set(key: string, value: string): void {
        this.#save({ ...FileOAuthStorage.#load(this.#file), [key]: value });
    }

    public delete(key: string): void {
        const values = FileOAuthStorage.#load(this.#file);
        Reflect.deleteProperty(values, key);
        this.#save(values);
    }
}

/** An error's message without its stack trace, which only names frames inside the MCP client. */
function describeError(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    const cause =
        error instanceof Error && 'cause' in error && error.cause instanceof Error ? `: ${error.cause.message}` : '';
    const text = `${message}${cause}`
        .split('\n')
        .filter((line) => !/^\s*at\b/u.test(line))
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

function entryKey(workspacePath: string | undefined, name: string): string {
    return JSON.stringify([workspacePath, name]);
}

function allowsOAuth(config: McpServerConfig): boolean {
    return (
        config.transport !== 'stdio' &&
        !Object.keys(config.headers ?? {}).some((header) => header.toLowerCase() === 'authorization')
    );
}

/**
 * Connects configured MCP servers through `@mastra/mcp`, tracks their status for the UI, and exposes their tools to agents.
 * Each server gets its own client so a failing or slow server never blocks the others.
 */
export class McpManager {
    readonly #entries = new Map<string, ServerEntry>();
    readonly #stopped = new Set<string>();
    readonly #oauthConnections = new Map<string, Promise<void>>();
    readonly #oauthSignIns = new Map<string, Promise<void>>();
    readonly #listeners = new Set<(workspacePath: string | undefined, servers: McpServerInfo[]) => void>();
    readonly #toolListeners = new Set<(workspacePath: string | undefined) => void>();
    readonly #oauthRedirectUrl: string;
    readonly #tokenDir: string;
    readonly #onAuthUrl: (url: string) => void;
    readonly #appVersion: string;
    readonly #legacyWorkspacePaths: (config: McpServerConfig) => readonly string[];

    public constructor(options: {
        oauthRedirectUrl: string;
        tokenDir: string;
        onAuthUrl: (url: string) => void;
        appVersion: string;
        legacyWorkspacePaths?: (config: McpServerConfig) => readonly string[];
    }) {
        this.#oauthRedirectUrl = options.oauthRedirectUrl;
        this.#tokenDir = options.tokenDir;
        this.#onAuthUrl = options.onAuthUrl;
        this.#appVersion = options.appVersion;
        this.#legacyWorkspacePaths = options.legacyWorkspacePaths ?? (() => []);
    }

    public onStatus(listener: (workspacePath: string | undefined, servers: McpServerInfo[]) => void): () => void {
        this.#listeners.add(listener);

        return () => this.#listeners.delete(listener);
    }

    /** Fires when a server starts or stops exposing tools, e.g. after an OAuth sign-in, so agents can pick them up. */
    public onToolsChanged(listener: (workspacePath: string | undefined) => void): () => void {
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
    public toolsOf(workspacePath: string | undefined): ToolsInput {
        const tools: ToolsInput = {};

        for (const entry of this.#entries.values()) {
            if (entry.workspacePath === workspacePath) {
                Object.assign(tools, entry.tools);
            }
        }

        return tools;
    }

    public skillServersOf(workspacePath: string | undefined): McpSkillServer[] {
        return [...this.#entries.values()].flatMap((entry) => {
            const { client, connectionId } = entry;
            const isConnected = () =>
                this.#entries.get(entry.key) === entry && entry.client === client && entry.info.status === 'connected';

            return entry.workspacePath === workspacePath && client && connectionId && isConnected()
                ? [{ name: entry.config.name, connectionId, skills: client.skills, isConnected }]
                : [];
        });
    }

    #notify(workspacePath: string | undefined): void {
        const servers = this.statuses(workspacePath);

        for (const listener of this.#listeners) {
            listener(workspacePath, servers);
        }
    }

    public statuses(workspacePath: string | undefined): McpServerInfo[] {
        return [...this.#entries.values()]
            .filter((entry) => entry.workspacePath === workspacePath)
            .map((entry) => structuredClone(entry.info));
    }

    public toolNames(workspacePath: string | undefined): Set<string> {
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

    public async disconnect(workspacePath: string | undefined): Promise<void> {
        const closing = [];

        for (const [key, entry] of this.#entries) {
            if (entry.workspacePath !== workspacePath) {
                continue;
            }

            this.#entries.delete(key);
            closing.push(McpManager.#stopEntry(entry));
        }

        await Promise.all(closing);
    }

    static async #stopEntry(entry: ServerEntry): Promise<void> {
        entry.operation?.abort();
        entry.operation = undefined;
        const { client } = entry;
        entry.client = undefined;
        entry.tools = {};
        entry.info.tools = [];
        delete entry.info.skills;
        entry.info.status = 'stopped';
        entry.info.error = entry.config.error;

        if (client) {
            entry.closing = client.disconnect().catch(() => undefined);
        }

        const closing = entry.closing;
        await closing;

        if (entry.closing === closing) {
            entry.closing = undefined;
        }
    }

    #entry(workspacePath: string | undefined, name: string): ServerEntry {
        const entry = this.#entries.get(entryKey(workspacePath, name));

        if (!entry) {
            throw new RouteError(`MCP server "${name}" is not configured`, 404);
        }

        return entry;
    }

    #oauthIdentity(config: McpServerConfig) {
        return {
            redirectUrl: this.#oauthRedirectUrl,
            clientInformation: config.oauthClientId ? { client_id: config.oauthClientId } : undefined,
            clientMetadataUrl: config.oauthClientId ? undefined : config.clientMetadataUrl,
        };
    }

    #oauthFile(config: McpServerConfig, workspacePath?: string): string {
        const key = createHash('sha256')
            .update(
                JSON.stringify([
                    workspacePath,
                    config.name,
                    config.url,
                    config.oauthClientId,
                    config.clientMetadataUrl,
                ]),
            )
            .digest('hex');

        return join(this.#tokenDir, `${key}.json`);
    }

    #oauthKey(entry: ServerEntry): string {
        return this.#oauthFile(entry.config, entry.config.scope === 'workspace' ? entry.workspacePath : undefined);
    }

    #oauthStorage(entry: ServerEntry): FileOAuthStorage {
        const storage = new FileOAuthStorage(this.#oauthKey(entry));

        if (entry.config.scope === 'user') {
            storage.migrateFrom(() => {
                const paths = new Set([entry.workspacePath, ...this.#legacyWorkspacePaths(entry.config)]);

                return [...paths].flatMap((path) => (path ? [this.#oauthFile(entry.config, path)] : []));
            });
        }

        return storage;
    }

    async #definition(entry: ServerEntry, signal: AbortSignal): Promise<MastraMCPServerDefinition> {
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

        if (allowsOAuth(config) && isOAuthUrl(definition.url)) {
            definition.fetch = async (url, init) => {
                const response = await fetch(url, {
                    ...init,
                    signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
                });

                if (
                    !signal.aborted &&
                    response.status === 401 &&
                    new URL(response.url).origin === definition.url.origin
                ) {
                    const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(response);
                    entry.challenge = {
                        resourceMetadataUrl: resourceMetadataUrl ?? entry.challenge?.resourceMetadataUrl,
                        scope: scope ?? entry.challenge?.scope,
                    };
                }

                return response;
            };

            const storage = this.#oauthStorage(entry);
            const identity = this.#oauthIdentity(config);
            const registration =
                identity.clientInformation || identity.clientMetadataUrl
                    ? identity
                    : await readOAuthRegistration(storage);

            if (registration) {
                return { ...definition, authProvider: createOAuthProvider(registration, storage) };
            }
        }

        return definition;
    }

    #connect(entry: ServerEntry, log: Logger): Promise<boolean> {
        if (!allowsOAuth(entry.config)) {
            return this.#connectEntry(entry, log);
        }

        // Queue negotiations for one identity so startup cannot rotate a shared refresh token twice.
        const key = this.#oauthKey(entry);
        const previous = this.#oauthConnections.get(key) ?? Promise.resolve();
        const connecting = previous.then(() => this.#connectEntry(entry, log));
        const settled = connecting.then(
            () => undefined,
            () => undefined,
        );

        this.#oauthConnections.set(key, settled);

        return connecting.finally(() => {
            if (this.#oauthConnections.get(key) === settled) {
                this.#oauthConnections.delete(key);
            }
        });
    }

    async #connectEntry(entry: ServerEntry, log: Logger): Promise<boolean> {
        const { config, info } = entry;

        if (
            !config.enabled ||
            entry.operation ||
            entry.client ||
            this.#stopped.has(entry.key) ||
            this.#entries.get(entry.key) !== entry
        ) {
            return false;
        }

        const operation = new AbortController();
        entry.operation = operation;
        entry.challenge = undefined;
        info.status = 'connecting';
        delete info.error;
        this.#notify(entry.workspacePath);
        let client: MCPClient | undefined;

        try {
            await entry.closing;
            operation.signal.throwIfAborted();
            const definition = await this.#definition(entry, operation.signal);
            operation.signal.throwIfAborted();

            if (entry.operation !== operation) {
                return false;
            }

            const connectionId = randomUUID();
            client = new MCPClient({
                id: connectionId,
                servers: { [config.name]: definition },
                timeout: CONNECT_TIMEOUT_MS,
                registerProcessHooks: false,
                clientInfo: { name: 'harness-the-power', version: this.#appVersion },
            });
            entry.client = client;
            // An empty tool list is valid. Check discovery errors before publishing the result.
            const { tools, errors, errorDetails: reportedErrorDetails } = await client.listToolsWithErrors();
            const errorDetails: Partial<typeof reportedErrorDetails> = reportedErrorDetails;
            operation.signal.throwIfAborted();

            if (errors[config.name]) {
                if (
                    definition.url &&
                    isOAuthUrl(definition.url) &&
                    allowsOAuth(config) &&
                    (errorDetails[config.name]?.httpStatus === 401 ||
                        client.getServerAuthState(config.name) === 'needs-auth')
                ) {
                    info.status = 'needs-auth';

                    return false;
                }

                throw new Error(errors[config.name]);
            }

            McpManager.#setTools(entry, client, tools);
            entry.connectionId = connectionId;
            info.status = 'connected';
            void this.#discoverSkills(entry, client, log);

            return true;
        } catch (error) {
            if (operation.signal.aborted) {
                return false;
            }

            info.status = 'error';
            info.error = [describeError(error), readStderr(client?.getServerStderr(config.name) as Readable | null)]
                .filter(Boolean)
                .join('\n');
            log.warn('MCP server failed to connect', { server: config.name, error: info.error });

            return false;
        } finally {
            if (entry.operation === operation) {
                entry.operation = undefined;

                if (info.status !== 'connected') {
                    entry.client = undefined;
                }

                this.#notify(entry.workspacePath);
            }

            if (client && entry.client !== client) {
                await client.disconnect().catch(() => undefined);
            }
        }
    }

    async #discoverSkills(entry: ServerEntry, client: MCPClient, log: Logger): Promise<void> {
        const name = entry.config.name;

        try {
            const catalogs = await client.skills.list();

            if (this.#entries.get(entry.key) !== entry || entry.client !== client || !Object.hasOwn(catalogs, name)) {
                return;
            }

            const skills = catalogs[name].map(({ uri, frontmatter, resources }) => ({
                uri,
                name: frontmatter.name,
                description: frontmatter.description,
                verifiable: resources !== 'dynamic',
            }));

            if (skills.length > 0) {
                entry.info.skills = skills;
                this.#notify(entry.workspacePath);
            }
        } catch (error) {
            if (this.#entries.get(entry.key) === entry && entry.client === client) {
                log.warn('MCP skill discovery failed', { server: name, error: describeError(error) });
            }
        }
    }

    static #setTools(
        entry: ServerEntry,
        client: MCPClient,
        all: Awaited<ReturnType<MCPClient['listToolsWithErrors']>>['tools'],
    ): void {
        const allowed =
            entry.config.tools === '*'
                ? undefined
                : new Set(entry.config.tools.map((tool) => `${entry.config.name}_${tool}`));
        const tools: ToolsInput = {};

        for (const [key, tool] of Object.entries(all)) {
            if (!allowed || allowed.has(key)) {
                const execute = tool.execute?.bind(tool);

                if (execute) {
                    // A turn may still hold a tool from an older connection. It must not reconnect a stopped server.
                    tool.execute = async (input, context): Promise<unknown> => {
                        if (entry.client !== client) {
                            throw new Error(`MCP server "${entry.config.name}" is disconnected`);
                        }

                        return execute(input, context);
                    };
                }

                tools[key] = tool;
            }
        }

        entry.tools = tools;
        entry.info.tools = Object.keys(tools).map((key) => key.slice(entry.config.name.length + 1));
    }

    /** Reconciles the configuration while keeping unchanged connections and manual stops. */
    public async connect(
        workspacePath: string | undefined,
        configs: McpServerConfig[],
        log: Logger,
        options: { background?: boolean } = {},
    ): Promise<McpConnection> {
        const retiring = [];
        const names = new Set(configs.map((config) => config.name));

        for (const [key, entry] of this.#entries) {
            if (entry.workspacePath === workspacePath && !names.has(entry.config.name)) {
                this.#entries.delete(key);
                this.#stopped.delete(key);
                retiring.push(McpManager.#stopEntry(entry));
            }
        }

        const connecting = configs.map(async (config) => {
            const key = entryKey(workspacePath, config.name);
            const previous = this.#entries.get(key);

            if (previous && isDeepStrictEqual(previous.config, config)) {
                return;
            }

            const entry: ServerEntry = {
                key,
                workspacePath,
                config,
                tools: {},
                info: {
                    name: config.name,
                    scope: config.scope,
                    sourceFile: config.sourceFile,
                    transport: config.transport,
                    enabled: config.enabled,
                    toggleId: config.toggleId,
                    disabledByUser: config.disabledByUser,
                    command: config.command,
                    args: config.args,
                    url: config.url,
                    status: 'stopped',
                    tools: [],
                    error: config.error,
                },
            };

            this.#entries.set(key, entry);

            if (previous) {
                await McpManager.#stopEntry(previous);
            }

            if (this.#entries.get(key) !== entry) {
                return;
            }

            const connected = await this.#connect(entry, log);

            if (connected && options.background) {
                this.#notifyToolsChanged(workspacePath);
            }
        });

        this.#notify(workspacePath);
        await Promise.all([...retiring, ...connecting]);
        this.#notify(workspacePath);

        return {
            tools: this.toolsOf(workspacePath),
            servers: this.statuses(workspacePath),
        };
    }

    public async start(workspacePath: string | undefined, name: string, log: Logger): Promise<void> {
        const entry = this.#entry(workspacePath, name);

        if (!entry.config.enabled) {
            throw new RouteError(entry.config.error ?? 'This MCP server is disabled', 409);
        }

        this.#stopped.delete(entry.key);

        if (await this.#connect(entry, log)) {
            this.#notifyToolsChanged(workspacePath);
        }
    }

    public async stop(workspacePath: string | undefined, name: string): Promise<void> {
        const entry = this.#entry(workspacePath, name);
        this.#stopped.add(entry.key);
        const wasConnected = entry.info.status === 'connected';
        const closing = McpManager.#stopEntry(entry);
        this.#notify(workspacePath);

        if (wasConnected) {
            this.#notifyToolsChanged(workspacePath);
        }

        await closing;
    }

    public authenticate(workspacePath: string | undefined, name: string, log: Logger): Promise<void> {
        const entry = this.#entry(workspacePath, name);

        if (entry.info.status === 'authenticating') {
            return Promise.resolve();
        }

        if (entry.info.status !== 'needs-auth') {
            throw new RouteError('This MCP server is not waiting for sign-in', 409);
        }

        const key = this.#oauthKey(entry);
        const pending = this.#oauthSignIns.get(key);

        if (pending) {
            return pending;
        }

        const signIn = this.#authenticate(entry, log).finally(() => this.#oauthSignIns.delete(key));
        this.#oauthSignIns.set(key, signIn);

        return signIn;
    }

    async #authenticate(entry: ServerEntry, log: Logger): Promise<void> {
        const { config, info, workspacePath } = entry;
        const operation = new AbortController();
        entry.operation = operation;
        info.status = 'authenticating';
        delete info.error;
        this.#notify(workspacePath);

        try {
            await authorizeMcp({
                serverUrl: new URL(config.url!),
                identity: this.#oauthIdentity(config),
                storage: this.#oauthStorage(entry),
                challenge: entry.challenge,
                signal: operation.signal,
                onAuthUrl: this.#onAuthUrl,
            });
            operation.signal.throwIfAborted();

            if (entry.operation !== operation) {
                return;
            }

            entry.operation = undefined;

            if (await this.#connect(entry, log)) {
                this.#notifyToolsChanged(workspacePath);
                const key = this.#oauthKey(entry);
                const related = [...this.#entries.values()].filter(
                    (other) => other.info.status === 'needs-auth' && this.#oauthKey(other) === key,
                );

                await Promise.all(
                    related.map(async (other) => {
                        if (await this.#connect(other, log)) {
                            this.#notifyToolsChanged(other.workspacePath);
                        }
                    }),
                );
            }
        } catch (error) {
            if (!operation.signal.aborted) {
                info.status = 'needs-auth';
                info.error = describeError(error);
                log.warn('MCP authorization failed', { server: config.name, error: info.error });
            }
        } finally {
            if (entry.operation === operation) {
                entry.operation = undefined;
                this.#notify(workspacePath);
            }
        }
    }
}

/** Opens a URL in the user's default browser without waiting for it. */
export function openInBrowser(url: string): void {
    let command;

    if (process.platform === 'darwin') {
        command = 'open';
    } else if (process.platform === 'win32') {
        command = 'rundll32.exe';
    } else {
        command = 'xdg-open';
    }

    const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];

    try {
        const child = spawn(command, args, { stdio: 'ignore', detached: true });
        child.on('error', () => undefined);
        child.unref();
    } catch {
        // The UI still receives the URL through the auth event.
    }
}
