import type {
    A2aCallerInput,
    A2aConfiguration,
    A2aIssuedCaller,
    A2aPublicationInput,
    A2aSettingsView,
    A2aStatus,
} from '../../shared/a2a';
import type { TelegramSettingsUpdate, TelegramSettingsView } from '../../shared/telegram';

export interface SettingsChoice {
    readonly id: string;
    readonly name: string;
}

interface SettingsFeedback {
    readonly reportError: (error: unknown, context: string) => void;
}

/** Trusted settings contributions receive only their own host operations, never the controller or API client. */
export interface TelegramSettingsHost extends SettingsFeedback {
    readonly loadSettings: () => Promise<TelegramSettingsView>;
    readonly saveSettings: (settings: TelegramSettingsUpdate) => Promise<TelegramSettingsView>;
    readonly listModes: (workspacePath?: string) => Promise<SettingsChoice[]>;
    readonly listScratchModes: () => Promise<SettingsChoice[]>;
    readonly copyReply: (message: string) => Promise<void>;
}

/** The host instance is stable for one app lifetime so one-time caller tokens survive settings-tab unmounts. */
export interface A2aSettingsHost extends SettingsFeedback {
    readonly loadSettings: () => Promise<A2aSettingsView>;
    readonly saveSettings: (settings: A2aConfiguration) => Promise<A2aStatus>;
    readonly resetStorage: (confirmation: string) => Promise<A2aSettingsView>;
    readonly listAgents: (workspacePath: string) => Promise<SettingsChoice[]>;
    readonly publishAgent: (publication: A2aPublicationInput) => Promise<A2aStatus>;
    readonly unpublishAgent: (id: string) => Promise<A2aStatus>;
    readonly issueCaller: (caller: A2aCallerInput) => Promise<A2aIssuedCaller>;
    readonly revokeCaller: (id: string) => Promise<A2aStatus>;
}
