import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { environmentValue, mergeEnvironment } from './env.js';
import type { CustomizationScope, CustomizationToggle, McpTransport } from '../shared/protocol.js';
import { WAITING_FOR_TRUST, parseJsonc } from './util.js';

export interface McpServerConfig extends CustomizationToggle {
    name: string;
    scope: CustomizationScope;
    /** Configuration file the server was read from. */
    sourceFile: string;
    transport: McpTransport;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    cwd?: string;
    url?: string;
    headers?: Record<string, string>;
    /** Tool names to expose; `*` (the default) exposes every tool of the server. */
    tools: string[] | '*';
    oauthClientId?: string;
    clientMetadataUrl?: string;
    /** False when the file disables the server or its definition is invalid; `error` explains why. */
    enabled: boolean;
    error?: string;
}

export interface McpConfigResult {
    servers: McpServerConfig[];
    /** Problems with whole configuration files. */
    errors: string[];
}

export type ConfigVariables = Record<string, string | undefined>;

/**
 * Expands `${NAME}`, `${NAME:-default}`, `${env:NAME}` (the form VS Code settings use) and `${workspaceFolder}`.
 * A variable that is not set expands to an empty string, as in Copilot, unless the expression names a default.
 */
export function expandVariables(value: string, variables: ConfigVariables): string {
    return value.replace(/\$\{([^}]+)\}/gu, (_match, expression: string) => {
        let name = expression.trim();
        let fallback: string | undefined;
        const separator = name.indexOf(':-');

        if (separator !== -1) {
            fallback = name.slice(separator + 2);
            name = name.slice(0, separator);
        }

        if (/^env[:.]/u.test(name)) {
            name = name.replace(/^env[:.]/u, '');
        }

        return environmentValue(variables, name) ?? fallback ?? '';
    });
}

function asRecord(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
}

function asStrings(value: unknown): string[] | undefined {
    if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
        return value;
    }

    return undefined;
}

function toServer(
    name: string,
    raw: Record<string, unknown>,
    scope: CustomizationScope,
    sourceFile: string,
    /** Variables for servers the user configured. */
    userVariables: ConfigVariables,
    /** Variables for servers a workspace defines, which add to the user's own. */
    workspaceVariables: ConfigVariables,
    trusted: boolean,
): McpServerConfig {
    const variables = scope === 'workspace' ? mergeEnvironment([userVariables, workspaceVariables]) : userVariables;
    const expand = (value: string): string => expandVariables(value, variables);
    const declaredType = typeof raw.type === 'string' ? raw.type.toLowerCase() : undefined;
    let transport: McpTransport;

    if (declaredType === 'stdio' || declaredType === 'sse' || declaredType === 'http') {
        transport = declaredType;
    } else {
        transport = raw.command ? 'stdio' : 'http';
    }

    const tools = asStrings(raw.tools);
    const server: McpServerConfig = {
        name,
        scope,
        sourceFile,
        transport,
        tools: tools && !tools.includes('*') ? tools : '*',
        enabled: raw.disabled !== true,
    };
    const unsupportedInput = JSON.stringify(raw).includes('${input:') || JSON.stringify(raw).includes('${command:');

    if (unsupportedInput) {
        return { ...server, enabled: false, error: 'Uses VS Code input prompts, which are not supported' };
    }

    if (transport === 'stdio') {
        if (typeof raw.command !== 'string' || raw.command.trim().length === 0) {
            return { ...server, enabled: false, error: 'Missing "command"' };
        }

        server.command = expand(raw.command);
        server.args = (asStrings(raw.args) ?? []).map(expand);
        const env: Record<string, string> = {};

        for (const [key, value] of Object.entries(asRecord(raw.env))) {
            if (typeof value === 'string' || typeof value === 'number') {
                env[key] = expand(String(value));
            }
        }

        server.env = env;

        if (typeof raw.cwd === 'string') {
            server.cwd = expand(raw.cwd);
        }
    } else {
        if (typeof raw.url !== 'string' || raw.url.trim().length === 0) {
            return { ...server, enabled: false, error: 'Missing "url"' };
        }

        server.url = expand(raw.url);
        const headers: Record<string, string> = {};

        for (const [key, value] of Object.entries(asRecord(raw.headers))) {
            if (typeof value === 'string') {
                headers[key] = expand(value);
            }
        }

        server.headers = headers;

        if (typeof raw.oauthClientId === 'string') {
            server.oauthClientId = raw.oauthClientId;
        }

        if (typeof raw.clientMetadataUrl === 'string') {
            server.clientMetadataUrl = raw.clientMetadataUrl;
        }
    }

    if (scope === 'workspace' && transport === 'stdio' && !trusted) {
        return { ...server, enabled: false, error: WAITING_FOR_TRUST };
    }

    return server;
}

/**
 * Reads the portable `mcpServers` format from `$COPILOT_HOME/mcp-config.json` and the workspace-root `.mcp.json`,
 * plus VS Code's `.vscode/mcp.json` (`servers` format). Workspace definitions override user ones with the same name.
 * Comments and trailing commas are accepted, as VS Code accepts them in these files.
 */
export function loadMcpServers(options: {
    workspaceRoot?: string;
    dataDir?: string;
    copilotHome: string;
    /** Variables for servers the user configured. */
    variables: ConfigVariables;
    /** Variables that add to those for servers the workspace defines; a folder's own `.env` belongs here. */
    workspaceVariables?: ConfigVariables;
    /** Whether workspace-defined stdio servers may start. */
    trusted: boolean;
}): McpConfigResult {
    const { workspaceRoot, copilotHome, dataDir, variables, workspaceVariables = {}, trusted } = options;
    const errors: string[] = [];
    const byName = new Map<string, McpServerConfig>();
    const files: { file: string; scope: CustomizationScope; key: string }[] = [
        { file: join(copilotHome, 'mcp-config.json'), scope: 'user', key: 'mcpServers' },
    ];

    if (dataDir && dataDir !== copilotHome) {
        files.push({ file: join(dataDir, 'mcp-config.json'), scope: 'user', key: 'mcpServers' });
    }

    if (workspaceRoot) {
        files.push({ file: join(workspaceRoot, '.mcp.json'), scope: 'workspace', key: 'mcpServers' });
        files.push({ file: join(workspaceRoot, '.vscode', 'mcp.json'), scope: 'workspace', key: 'servers' });
    }

    for (const { file, scope, key } of files) {
        if (!existsSync(file)) {
            continue;
        }

        const parsed = parseJsonc(readFileSync(file, 'utf8'));

        if (parsed === undefined) {
            errors.push(`${file}: not valid JSON (comments and trailing commas are allowed)`);
            continue;
        }

        const map = asRecord(asRecord(parsed)[key]);

        for (const [name, raw] of Object.entries(map)) {
            byName.set(name, toServer(name, asRecord(raw), scope, file, variables, workspaceVariables, trusted));
        }
    }

    return { servers: [...byName.entries()].map(([name, server]) => ({ ...server, name })), errors };
}
