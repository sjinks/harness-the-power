import type { ApiRoute } from '@mastra/core/server';
import type { A2aCallerInput, A2aConfiguration, A2aPublicationInput } from '../../../shared/a2a.js';
import type { A2aListener } from './listener.js';
import { body, route } from '../../http/route.js';

type A2aAdministration = Pick<
    A2aListener,
    'status' | 'configure' | 'resetStorage' | 'publish' | 'unpublish' | 'issueCaller' | 'revokeCaller'
>;

/** The listener is attached after Mastra initializes its route registry. */
export function createA2aRoutes(getListener: () => A2aAdministration): ApiRoute[] {
    return [
        route('/htp/a2a', 'GET', async (c) => c.json(await getListener().status())),
        route('/htp/a2a', 'PUT', async (c) => c.json(await getListener().configure(await body<A2aConfiguration>(c)))),
        route('/htp/a2a/reset', 'POST', async (c) =>
            c.json(await getListener().resetStorage(await body<{ confirmation?: unknown }>(c))),
        ),
        route('/htp/a2a/publications', 'POST', async (c) =>
            c.json(await getListener().publish(await body<A2aPublicationInput>(c))),
        ),
        route('/htp/a2a/publications/:id', 'DELETE', async (c) =>
            c.json(await getListener().unpublish(c.req.param('id'))),
        ),
        route('/htp/a2a/callers', 'POST', async (c) =>
            c.json(await getListener().issueCaller(await body<A2aCallerInput>(c))),
        ),
        route('/htp/a2a/callers/:id', 'DELETE', async (c) =>
            c.json(await getListener().revokeCaller(c.req.param('id'))),
        ),
    ];
}
