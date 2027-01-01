import { supportsDaybreakBlue } from '../../shared/daybreak';
import type { SlashCommandPlugin } from './slash-commands';

/** The host binds these operations to one existing conversation. */
export interface DaybreakCommandHost {
    toggleDaybreak(): Promise<{ enabled: boolean; modelId: string }>;
    updateModelId(modelId: string | undefined): void;
    notify(message: string): void;
}

/** A built-in extension contributes the action without receiving the app controller or raw credentials. */
export function daybreakSlashCommands<Context>(
    hostOf: (context: Context) => DaybreakCommandHost,
): SlashCommandPlugin<Context> {
    return {
        id: 'htp.daybreak',
        commands: [
            {
                kind: 'host-action',
                id: '/daybreak',
                detail: 'Turn Daybreak Blue on or off',
                icon: 'shield',
                progress: 'Updating Daybreak Blue…',
                scope: 'session',
                arguments: 'none',
                duringRun: false,
                blockDuringSessionAction: true,
                discover: ({ routerId, modelId }) => !routerId && supportsDaybreakBlue(modelId),
                refusal: ({ routerId }) =>
                    routerId ? 'Select a concrete model before changing Daybreak Blue.' : undefined,
                run: async (context) => {
                    const host = hostOf(context);
                    const { enabled, modelId } = await host.toggleDaybreak();
                    host.updateModelId(enabled ? modelId : undefined);
                    host.notify(enabled ? 'Daybreak Blue on' : 'Daybreak Blue off');
                },
            },
        ],
    };
}
