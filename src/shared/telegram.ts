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
    scratchWorkspacePath: string;
    tokenConfigured: boolean;
    status: 'off' | 'starting' | 'polling' | 'error';
    error?: string;
}
