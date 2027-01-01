import type { LspServerInfo, McpServerInfo } from '../../../shared/protocol';

const MCP_STATUS: Record<McpServerInfo['status'], { label: string; tone: string }> = {
    stopped: { label: 'Stopped', tone: 'chrome' },
    connecting: { label: 'Connecting', tone: 'yellow' },
    connected: { label: 'Connected', tone: 'green' },
    'needs-auth': { label: 'Sign-in required', tone: 'yellow' },
    authenticating: { label: 'Signing in', tone: 'yellow' },
    error: { label: 'Error', tone: 'magenta' },
};

const LSP_STATUS: Record<LspServerInfo['status'], { label: string; tone: string }> = {
    idle: { label: 'Ready', tone: 'green' },
    starting: { label: 'Starting', tone: 'yellow' },
    ready: { label: 'Running', tone: 'green' },
    error: { label: 'Configuration error', tone: 'magenta' },
    unavailable: { label: 'Not installed', tone: 'chrome' },
};

/** Whether a server is held back until the user trusts the folder it comes from. */
export function waitsForTrust(server: { error?: string }): boolean {
    return /[tT][rR][uU][sS][tT]/u.test(server.error ?? '');
}

export function mcpStatus(server: McpServerInfo): { tone: string; label: string } {
    if (server.disabledByUser) {
        return { tone: 'chrome', label: 'Disabled' };
    }

    if (waitsForTrust(server)) {
        return { tone: 'yellow', label: 'Waiting for trust' };
    }

    return MCP_STATUS[server.status];
}

export function lspStatus(server: LspServerInfo): { tone: string; label: string } {
    if (!server.disabledByUser && waitsForTrust(server)) {
        return { tone: 'yellow', label: 'Waiting for trust' };
    }

    if (server.enabled) {
        return LSP_STATUS[server.status];
    }

    return { tone: 'chrome', label: 'Disabled' };
}
