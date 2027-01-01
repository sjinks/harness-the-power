/**
 * Narrow callbacks a trusted, built-in channel may contribute to the session
 * controller. No workspace, command output or credential access is granted
 * by this interface; the core still owns session and tool policy.
 */
export interface BackgroundProcessExit {
    threadId?: string;
    pid: string;
    exitCode: number;
}

export interface ChannelSessionHooks {
    promptForSession?: (sessionId?: string) => string | undefined;
    /** Process-exit notifications are synchronous; observers own any work they schedule. */
    backgroundProcessExited?: (exit: BackgroundProcessExit) => undefined;
}
