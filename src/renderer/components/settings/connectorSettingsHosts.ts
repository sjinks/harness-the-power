import type { AppController } from '../../state/controller';
import type { A2aSettingsHost, SettingsChoice, TelegramSettingsHost } from '../../plugins/settings-hosts';

interface ConnectorSettingsHosts {
    readonly telegram: TelegramSettingsHost;
    readonly a2a: A2aSettingsHost;
}

const hosts = new WeakMap<AppController, ConnectorSettingsHosts>();

function choices(values: readonly SettingsChoice[]): SettingsChoice[] {
    return values.map(({ id, name }) => ({ id, name }));
}

/** Bind the current API lazily and keep each connector's object identity stable across renders. */
export function connectorSettingsHosts(app: AppController): ConnectorSettingsHosts {
    const cached = hosts.get(app);

    if (cached) {
        return cached;
    }

    const reportError = (error: unknown, context: string) => app.fail(error, context);
    const telegram: TelegramSettingsHost = {
        loadSettings: () => app.api.telegramSettings(),
        saveSettings: (settings) => app.api.updateTelegramSettings(settings),
        listModes: async (workspacePath) => choices((await app.api.models(workspacePath)).modes),
        listScratchModes: async () => choices(await app.api.telegramScratchModes()),
        copyReply: async (message) => {
            await (window.htp ? window.htp.copyText(message) : navigator.clipboard.writeText(message));
            app.toast('success', 'Telegram reply copied');
        },
        reportError,
    };
    const a2a: A2aSettingsHost = {
        loadSettings: () => app.api.a2aSettings(),
        saveSettings: (settings) => app.api.updateA2aSettings(settings),
        resetStorage: (confirmation) => app.api.resetA2aStorage(confirmation),
        listAgents: async (workspacePath) =>
            choices(
                (await app.api.customizations(workspacePath)).agents.filter(
                    (agent) => !agent.error && !agent.disabledByUser,
                ),
            ),
        publishAgent: (publication) => app.api.publishA2aAgent(publication),
        unpublishAgent: (id) => app.api.unpublishA2aAgent(id),
        issueCaller: (caller) => app.api.issueA2aCaller(caller),
        revokeCaller: (id) => app.api.revokeA2aCaller(id),
        reportError,
    };
    const bound = Object.freeze({ telegram: Object.freeze(telegram), a2a: Object.freeze(a2a) });

    hosts.set(app, bound);

    return bound;
}
