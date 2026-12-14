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

export interface TelegramSettingsView extends TelegramSettings {
    /** Failed replies retained for this app process; never automatically replay ambiguous sends. */
    deliveryFailures?: { id: string; threadId: string; message: string; reason: string }[];
    scratchWorkspacePath: string;
    tokenConfigured: boolean;
    status: 'off' | 'starting' | 'polling' | 'error';
    error?: string;
}
