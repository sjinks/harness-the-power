import type { SessionSummary, WorkspaceInfo } from '../../shared/protocol';

/** Open folders and persisted history both contribute groups; listing history does not open a folder. */
export function sessionGroups(sessions: SessionSummary[], workspaces: WorkspaceInfo[], filter: string) {
    const needle = filter.trim().toLowerCase();
    const visible = sessions.filter((session) => !needle || session.title.toLowerCase().includes(needle));
    const paths = new Set(workspaces.map((workspace) => workspace.path));

    for (const session of visible) {
        if (session.workspacePath && !session.done) {
            paths.add(session.workspacePath);
        }
    }

    return {
        chats: visible.filter((session) => !session.workspacePath && !session.done),
        workspaces: [...paths].map((path) => ({
            path,
            workspace: workspaces.find((workspace) => workspace.path === path),
            sessions: visible.filter((session) => session.workspacePath === path && !session.done),
        })),
        done: visible.filter((session) => session.done),
    };
}
