import { join } from 'node:path';
import { createTelegramRoutes } from '../integrations/telegram/routes.js';
import type { Logger } from '../log.js';
import { TelegramService } from '../telegram.js';
import type { ManagedBuiltinConnector } from './connectors.js';

interface TelegramConnectorOptions {
    dataDir: string;
    log: Logger;
    apiUrl?: string;
}

/** Each runtime owns its own Telegram service and queued polling lifecycle. */
export function createTelegramConnector(options: TelegramConnectorOptions): ManagedBuiltinConnector<TelegramService> {
    let service: TelegramService | undefined;

    return {
        id: 'htp.telegram',
        channelSessionHooks: {},
        administrationRoutes: createTelegramRoutes,
        start(workspaces) {
            service = new TelegramService(
                join(options.dataDir, 'telegram.json'),
                workspaces,
                options.log,
                options.apiUrl,
            );
            // Telegram polling must not block runtime readiness. Own unexpected
            // startup rejections without exposing bot credentials in logs.
            void service.start().catch(() => options.log.warn('Telegram connector startup failed.'));

            return Promise.resolve(service);
        },
        async close() {
            await service?.shutdown();
        },
    };
}
