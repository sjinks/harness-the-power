import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { CustomLSPServer } from '@mastra/core/workspace';
import { mergeEnvironment } from './env.js';
import type { CustomizationToggle, LspServerInfo } from '../shared/protocol.js';
import { type ConfigVariables, expandVariables } from './mcp-config.js';
import { WAITING_FOR_TRUST, parseJsonc } from './util.js';

export interface LspServerConfig extends CustomizationToggle {
    name: string;
    scope: LspServerInfo['scope'];
    sourceFile: string;
    command?: string;
    args: string[];
    /** Extension (with the dot) → language id. */
    fileExtensions: Record<string, string>;
    initializationOptions?: Record<string, unknown>;
    /** Project root relative to the workspace, from `rootUri`. */
    rootUri?: string;
    disabled: boolean;
    error?: string;
}

/** Language servers Mastra knows out of the box; their definitions carry the right per-extension language ids. */
export const BUILTIN_LSP_SERVERS = ['typescript', 'eslint', 'python', 'go', 'rust'] as const;

const DEFAULT_DISABLED = new Set(['eslint']);

function asRecord(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
}

function toServer(
    name: string,
    raw: Record<string, unknown>,
    scope: LspServerInfo['scope'],
    file: string,
    variables: ConfigVariables,
    trusted: boolean,
): LspServerConfig {
    const server: LspServerConfig = {
        name,
        scope,
        sourceFile: file,
        args: [],
        fileExtensions: {},
        disabled: raw.disabled === true,
    };

    if (typeof raw.bash === 'string' && process.platform !== 'win32') {
        server.command = 'bash';
        server.args = ['-c', expandVariables(raw.bash, variables)];
    } else if (typeof raw.powershell === 'string' && process.platform === 'win32') {
        server.command = 'powershell';
        server.args = ['-Command', raw.powershell];
    } else if (typeof raw.command === 'string') {
        server.command = expandVariables(raw.command, variables);
        const args = Array.isArray(raw.args) ? raw.args.filter((arg): arg is string => typeof arg === 'string') : [];
        server.args = args.map((arg) => expandVariables(arg, variables));
    } else if (!server.disabled) {
        server.error = 'Missing "command"';
    }

    for (const [extension, language] of Object.entries(asRecord(raw.fileExtensions))) {
        if (typeof language === 'string') {
            server.fileExtensions[extension.startsWith('.') ? extension : `.${extension}`] = language;
        }
    }

    if (server.command && Object.keys(server.fileExtensions).length === 0) {
        server.error ??= 'Missing "fileExtensions"';
    }

    if (typeof raw.rootUri === 'string') {
        server.rootUri = raw.rootUri;
    }

    if (raw.initializationOptions !== undefined) {
        server.initializationOptions = asRecord(raw.initializationOptions);
    }

    if (scope === 'workspace' && !trusted && server.command && !server.disabled) {
        // A language server is a program the folder names; it waits for trust like a workspace MCP server does.
        server.error = WAITING_FOR_TRUST;
    }

    return server;
}

/** Reads the Copilot CLI `lspServers` format from `$COPILOT_HOME/lsp-config.json` and the workspace `.github/lsp.json`. */
export function loadLspServers(options: {
    workspaceRoot?: string;
    dataDir?: string;
    copilotHome: string;
    /** Variables for servers the user configured. */
    variables: ConfigVariables;
    /** Variables that add to those for servers the workspace defines; a folder's own `.env` belongs here. */
    workspaceVariables?: ConfigVariables;
    /** Whether servers the workspace defines may start. */
    trusted?: boolean;
}): { servers: LspServerConfig[]; errors: string[] } {
    const { workspaceRoot, copilotHome, dataDir, variables, workspaceVariables = {}, trusted = true } = options;
    const errors: string[] = [];
    const byName = new Map<string, LspServerConfig>();
    const files: { file: string; scope: 'user' | 'workspace' }[] = [
        { file: join(copilotHome, 'lsp-config.json'), scope: 'user' },
    ];

    if (dataDir && dataDir !== copilotHome) {
        files.push({ file: join(dataDir, 'lsp-config.json'), scope: 'user' });
    }

    if (workspaceRoot) {
        files.push({ file: join(workspaceRoot, '.github', 'lsp.json'), scope: 'workspace' });
        files.push({ file: join(workspaceRoot, '.htp', 'lsp.json'), scope: 'workspace' });
    }

    for (const { file, scope } of files) {
        if (!existsSync(file)) {
            continue;
        }

        const parsed = parseJsonc(readFileSync(file, 'utf8'));

        if (parsed === undefined) {
            errors.push(`${file}: not valid JSON (comments and trailing commas are allowed)`);
            continue;
        }

        for (const [name, value] of Object.entries(asRecord(asRecord(parsed).lspServers))) {
            byName.set(
                name,
                toServer(
                    name,
                    asRecord(value),
                    scope,
                    file,
                    scope === 'workspace' ? mergeEnvironment([variables, workspaceVariables]) : variables,
                    trusted,
                ),
            );
        }
    }

    for (const name of BUILTIN_LSP_SERVERS) {
        if (!byName.has(name)) {
            byName.set(name, {
                name,
                scope: 'builtin',
                sourceFile: '',
                args: [],
                fileExtensions: {},
                disabled: DEFAULT_DISABLED.has(name),
            });
        }
    }

    return { servers: [...byName.entries()].map(([name, server]) => ({ ...server, name })), errors };
}

/** Maps the configured servers onto Mastra's workspace LSP configuration. */
export function toMastraLspConfig(
    servers: LspServerConfig[],
    workspaceRoot: string,
): {
    root: string;
    servers: Record<string, CustomLSPServer>;
    binaryOverrides: Record<string, string>;
    disableServers: string[];
} {
    const custom: Record<string, CustomLSPServer> = {};
    const binaryOverrides: Record<string, string> = {};
    const disableServers: string[] = [];

    for (const server of servers) {
        const builtin = BUILTIN_LSP_SERVERS.includes(server.name as (typeof BUILTIN_LSP_SERVERS)[number]);

        if (server.disabled) {
            if (builtin) {
                disableServers.push(server.name);
            }

            continue;
        }

        if (!server.command || server.error) {
            // Nothing to start. A built-in without a command of its own is left to Mastra's own definition.
            continue;
        }

        const command = [server.command, ...server.args]
            .map((part) => (/[\s"]/u.test(part) ? JSON.stringify(part) : part))
            .join(' ');

        if (
            BUILTIN_LSP_SERVERS.includes(server.name as (typeof BUILTIN_LSP_SERVERS)[number]) &&
            Object.keys(server.fileExtensions).length === 0
        ) {
            binaryOverrides[server.name] = command;
            continue;
        }

        // Mastra uses a custom server's first language id for every extension, so declare one server per language id.
        const byLanguage = new Map<string, string[]>();

        for (const [extension, language] of Object.entries(server.fileExtensions)) {
            byLanguage.set(language, [...(byLanguage.get(language) ?? []), extension]);
        }

        [...byLanguage.entries()].forEach(([language, extensions], index) => {
            const id = index === 0 ? server.name : `${server.name}-${language}`;
            custom[id] = {
                id,
                name: `${server.name} (${language})`,
                languageIds: [language],
                extensions,
                markers: ['.git'],
                command,
                ...(server.initializationOptions ? { initializationOptions: server.initializationOptions } : {}),
            };
        });
    }

    return { root: workspaceRoot, servers: custom, binaryOverrides, disableServers };
}

const BUILTIN_BINARIES: Partial<Record<string, string[]>> = {
    typescript: ['typescript-language-server'],
    eslint: ['vscode-eslint-language-server'],
    python: ['pyright-langserver', 'basedpyright-langserver', 'pylsp'],
    go: ['gopls'],
    rust: ['rust-analyzer'],
};

function findExecutable(names: string[], searchDirs: string[]): boolean {
    const directories = [...searchDirs, ...(process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':')];

    return names.some((name) =>
        directories.some(
            (dir) => dir.length > 0 && existsSync(join(dir, process.platform === 'win32' ? `${name}.cmd` : name)),
        ),
    );
}

/**
 * Whether a server's binary can be found: on `PATH`, in the workspace's `node_modules/.bin`, or in the harness's own
 * `node_modules` (which ships `typescript-language-server`).
 */
export function isLspServerAvailable(
    server: LspServerConfig,
    workspaceRoot: string | undefined,
    appRoot: string,
): boolean {
    if (server.disabled || server.error) {
        return false;
    }

    const searchDirs = [
        join(appRoot, 'node_modules', '.bin'),
        ...(workspaceRoot ? [join(workspaceRoot, 'node_modules', '.bin')] : []),
    ];
    const names = BUILTIN_BINARIES[server.name];

    if (names && Object.keys(server.fileExtensions).length === 0) {
        return findExecutable(names, searchDirs);
    }

    return server.command ? findExecutable([basename(server.command)], searchDirs) : false;
}
