export interface TelegramSettings {
    enabled: boolean;
    senderIds: string[];
    workspacePath: string;
    modeId: string;
}

export interface TelegramSettingsUpdate extends TelegramSettings {
    /** Omit to keep the saved token. An empty string clears it. */
    botToken?: string;
}

export type TelegramDeliveryFailureReason = 'permanent' | 'exhausted' | 'ambiguous';

export type TelegramDeliveryDiagnosticReason =
    | 'timeout'
    | 'connect-timeout'
    | 'response-timeout'
    | 'dns'
    | 'connection-refused'
    | 'connection-reset'
    | 'network-unreachable'
    | 'socket'
    | 'tls'
    | 'transport-aborted'
    | 'transport-multiple'
    | 'transport'
    | 'invalid-json'
    | 'unexpected-response'
    | 'rate-limited'
    | 'server-rejected';

export interface TelegramDeliveryDiagnostic {
    reason: TelegramDeliveryDiagnosticReason;
    retryAfterSeconds?: number;
    invalidRetryAfter?: true;
}

export interface TelegramSettingsView extends TelegramSettings {
    /** Failed replies retained for this app process; never automatically replay ambiguous sends. */
    deliveryFailures?: {
        id: string;
        threadId: string;
        message: string;
        reason: TelegramDeliveryFailureReason;
        diagnostic?: TelegramDeliveryDiagnostic;
    }[];
    scratchWorkspacePath: string;
    tokenConfigured: boolean;
    status: 'off' | 'starting' | 'polling' | 'error';
    error?: string;
}
