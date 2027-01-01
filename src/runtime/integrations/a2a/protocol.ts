import type { ReadableStream } from 'node:stream/web';
import { z } from 'zod';
import { A2A_LIMITS, type A2aPublication, type A2aTask, agentIdSchema } from './ledger.js';

export const envelopeSchema = z
    .object({
        jsonrpc: z.literal('2.0'),
        id: z.union([z.string().max(128), z.number(), z.null()]),
        method: z.string().min(1).max(128),
        params: z.unknown().optional(),
    })
    .strict();
export const sendSchema = z
    .object({
        message: z
            .object({
                kind: z.literal('message').optional(),
                messageId: z.string().min(1).max(A2A_LIMITS.messageIdCharacters),
                role: z.literal('user'),
                parts: z
                    .array(
                        z.object({ kind: z.literal('text'), text: z.string().max(A2A_LIMITS.textCharacters) }).strict(),
                    )
                    .min(1)
                    .max(A2A_LIMITS.textParts),
            })
            .strict(),
    })
    .strict();
export const taskParamsSchema = z.object({ id: z.string().min(1).max(128) }).strict();

export class RpcError extends Error {
    public constructor(
        public readonly code: number,
        message: string,
    ) {
        super(message);
    }
}

export function json(value: unknown, status = 200): Response {
    return Response.json(value, {
        status,
        headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
    });
}

export function rpcFailure(id: unknown, code: number, message: string): Response {
    return json({ jsonrpc: '2.0', id, error: { code, message } });
}

export function taskView(task: A2aTask) {
    return {
        kind: 'task' as const,
        id: task.id,
        contextId: task.id,
        status: {
            state: task.state,
            timestamp: task.timestamp,
            message: {
                kind: 'message' as const,
                messageId: `${task.id}-status`,
                role: 'agent' as const,
                parts: [{ kind: 'text' as const, text: task.statusMessage }],
            },
        },
        ...(task.state === 'completed' && task.output
            ? {
                  artifacts: [
                      { artifactId: `${task.id}-result`, parts: [{ kind: 'text' as const, text: task.output }] },
                  ],
              }
            : {}),
    };
}

export function protocolRoute(request: Request) {
    const url = new URL(request.url);

    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.protocol !== 'http:') {
        return json({ error: 'Loopback HTTP listener required' }, 403);
    }

    const origin = request.headers.get('origin');

    if (origin && origin !== url.origin) {
        return json({ error: 'Cross-origin access is not supported' }, 403);
    }

    const card =
        request.method === 'GET' && /^\/api\/\.well-known\/([a-zA-Z0-9_-]+)\/agent-card\.json$/u.exec(url.pathname);
    const rpc = request.method === 'POST' && /^\/api\/a2a\/([a-zA-Z0-9_-]+)$/u.exec(url.pathname);
    const agentId = card ? card[1] : rpc && rpc[1];

    if (!agentId || !agentIdSchema.safeParse(agentId).success || url.search) {
        return json({ error: 'Not found' }, 404);
    }

    return { card, agentId, origin: url.origin };
}

export function agentCard(publication: A2aPublication, origin: string, authenticated: boolean) {
    return {
        protocolVersion: '0.3.0',
        name: publication.name,
        description:
            'An explicitly published Harness the Power workspace. Tool approvals and questions are resolved locally.',
        url: `${origin}/api/a2a/${publication.id}`,
        preferredTransport: 'JSONRPC',
        version: '1.0.0',
        capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: false },
        defaultInputModes: ['text/plain'],
        defaultOutputModes: ['text/plain'],
        skills: [
            {
                id: 'workspace-task',
                name: 'Workspace task',
                description: 'Submit one text task; poll or cancel it.',
                tags: ['workspace'],
            },
        ],
        ...(authenticated
            ? {
                  securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
                  security: [{ bearer: [] }],
              }
            : {}),
    };
}

export async function readBody(request: Request): Promise<unknown> {
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        throw new RpcError(-32600, 'Content-Type must be application/json.');
    }

    if (request.headers.has('content-encoding')) {
        throw new RpcError(-32600, 'Encoded request bodies are not supported.');
    }

    const length = request.headers.get('content-length');

    if (length && (!/^\d+$/u.test(length) || Number(length) > A2A_LIMITS.bodyBytes)) {
        throw new RpcError(-32600, 'Request body exceeds the limit.');
    }

    const stream = request.body as ReadableStream<Uint8Array> | null;
    const reader = stream?.getReader();

    if (!reader) {
        throw new RpcError(-32700, 'Invalid JSON.');
    }

    const chunks: Uint8Array[] = [];
    let size = 0;
    // A slow client must not monopolize the serialized acceptance queue indefinitely.
    const deadline = Date.now() + 5000;
    const timeout = setTimeout(() => {
        void reader.cancel().catch(() => undefined);
    }, 5000);

    try {
        while (true) {
            const chunk = await reader.read();

            if (chunk.done) {
                break;
            }

            size += chunk.value.length;

            if (size > A2A_LIMITS.bodyBytes) {
                void reader.cancel().catch(() => undefined);

                throw new RpcError(-32600, 'Request body exceeds the limit.');
            }

            chunks.push(chunk.value);
        }

        if (Date.now() >= deadline) {
            throw new RpcError(-32600, 'Request body timed out.');
        }

        return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    } catch (error) {
        if (error instanceof RpcError) {
            throw error;
        }

        throw new RpcError(-32700, 'Invalid JSON.');
    } finally {
        clearTimeout(timeout);
        reader.releaseLock();
    }
}
