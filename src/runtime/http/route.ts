import type { ApiRoute } from '@mastra/core/server';
import { registerApiRoute } from '@mastra/core/server';
import type { Context } from 'hono';
import { RouteError } from '../util.js';

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

/** The slice of a Hono context the handlers use. */
export interface RouteContext {
    req: {
        param: (name: string) => string;
        query: (name: string) => string | undefined;
        json: () => Promise<unknown>;
        raw: Request;
    };
    json: (data: unknown, status?: number) => Response;
}

type Handler = (c: RouteContext) => Promise<Response>;

function asRouteContext(c: Context): RouteContext {
    return c as unknown as RouteContext;
}

export function route(path: string, method: Method, handler: Handler): ApiRoute {
    return registerApiRoute(path, {
        method,
        handler: async (c: Context) => {
            try {
                return await handler(asRouteContext(c));
            } catch (error) {
                const status = error instanceof RouteError ? error.status : 500;
                let message: string;

                if (error instanceof RouteError) {
                    message = error.message;
                } else if (error instanceof Error) {
                    message = error.message;
                } else {
                    message = String(error);
                }

                return new Response(JSON.stringify({ error: message }), {
                    status,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
        },
    });
}

export async function body<T extends object>(c: RouteContext): Promise<T> {
    const parsed = (await c.req.json().catch(() => undefined)) as T | undefined;

    if (!parsed || typeof parsed !== 'object') {
        throw new RouteError('Expected a JSON object in the request body', 400);
    }

    return parsed;
}
