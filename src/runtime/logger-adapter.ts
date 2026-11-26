import type { IMastraLogger } from '@mastra/core/logger';
import type { Logger } from './log.js';

function details(args: unknown[]): Record<string, unknown> | undefined {
    if (args.length === 0) {
        return undefined;
    }
    return { detail: args.length === 1 ? args[0] : args };
}

/** Warnings that only matter for multi-user deployments; the harness has a single local user. */
const SINGLE_USER_NOISE = ['mapUserToResourceId'];

/** Routes Mastra's logging into the harness logger so everything ends up in the same log file. */
export function createMastraLogger(log: Logger): IMastraLogger {
    return {
        debug: (message: string, ...args: unknown[]) => log.debug(message, details(args)),
        info: (message: string, ...args: unknown[]) => log.info(message, details(args)),
        warn: (message: string, ...args: unknown[]) => {
            if (!SINGLE_USER_NOISE.some((text) => message.includes(text))) {
                log.warn(message, details(args));
            }
        },
        error: (message: string, ...args: unknown[]) => log.error(message, details(args)),
        trackException: (error: Error) => log.error(error.message),
        getTransports: () => new Map(),
        listLogs: async () => ({ logs: [], total: 0, page: 0, perPage: 0, hasMore: false }),
        listLogsByRunId: async () => ({ logs: [], total: 0, page: 0, perPage: 0, hasMore: false }),
    } as unknown as IMastraLogger;
}
