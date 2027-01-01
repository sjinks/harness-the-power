import type { WorkspaceManager } from '../workspaces.js';

/**
 * Operations channel integrations need for an already-open workspace and its sessions.
 * This is a compile-time dependency boundary, not a security sandbox: the manager
 * still enforces workspace and session policy.
 */
export type IntegrationWorkspaceSessions = Pick<
    WorkspaceManager,
    'find' | 'refresh' | 'createSession' | 'sendMessage' | 'runStatus' | 'abortSessionIf' | 'dispatchGeneration'
>;
