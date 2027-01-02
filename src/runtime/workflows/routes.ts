import type { ApiRoute } from '@mastra/core/server';
import { z } from 'zod';
import { workflowStartSchema } from '../../shared/workflows.js';
import { type RouteContext, route } from '../http/route.js';
import { RouteError } from '../util.js';
import type { WorkflowService } from './service.js';

function workspace(c: RouteContext): string {
    const value = z.string().min(1).max(4096).safeParse(c.req.query('workspace'));

    if (!value.success) {
        throw new RouteError('A workspace is required.', 400);
    }

    return value.data;
}

function runId(c: RouteContext): string {
    const value = z.uuid().safeParse(c.req.param('id'));

    if (!value.success) {
        throw new RouteError('Invalid run identifier.', 400);
    }

    return value.data;
}

export function workflowRoutes(service: () => WorkflowService): ApiRoute[] {
    return [
        route('/htp/workflows', 'GET', async (c) => c.json(service().definitions(workspace(c)))),
        route('/htp/workflow-runs', 'GET', async (c) => {
            const offset = z.coerce
                .number()
                .int()
                .min(0)
                .max(1000000)
                .safeParse(c.req.query('offset') ?? 0);

            if (!offset.success) {
                throw new RouteError('Invalid history offset.', 400);
            }

            return c.json(await service().list(workspace(c), offset.data));
        }),
        route('/htp/workflow-runs', 'POST', async (c) => {
            const request = workflowStartSchema.safeParse(await c.req.json().catch(() => undefined));

            if (!request.success) {
                throw new RouteError('Invalid workflow request.', 400);
            }

            return c.json(await service().start(request.data));
        }),
        route('/htp/workflow-runs/:id', 'GET', async (c) => c.json(await service().get(workspace(c), runId(c)))),
        route('/htp/workflow-runs/:id/cancel', 'POST', async (c) =>
            c.json(await service().cancel(workspace(c), runId(c))),
        ),
    ];
}
