import type { ApiRoute } from '@mastra/core/server';
import { body, route } from '../../http/route.js';
import type { TelegramService } from '../../telegram.js';
import { modeInfos } from '../../workspace/mode-info.js';

type TelegramAdministration = Pick<TelegramService, 'view' | 'configure' | 'openScratchWorkspace'>;

/** Existing desktop administration routes; the host owns readiness and authentication. */
export function createTelegramRoutes(getService: () => TelegramAdministration): ApiRoute[] {
    return [
        route('/htp/settings/telegram', 'GET', async (c) => c.json(getService().view())),
        route('/htp/settings/telegram', 'PUT', async (c) =>
            c.json(await getService().configure(await body<object>(c))),
        ),
        route('/htp/settings/telegram/scratch-workspace', 'POST', async (c) =>
            c.json(modeInfos(await getService().openScratchWorkspace())),
        ),
    ];
}
