import { createHash, timingSafeEqual } from 'node:crypto';
import type { A2aMetadata } from './ledger.js';
import { json } from './protocol.js';

export const ANONYMOUS_ID = 'anonymous';

export function digest(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

export function authorizeCaller(metadata: A2aMetadata, request: Request, agentId: string): string | Response {
    const authorization = request.headers.get('authorization');

    if (!authorization && !metadata.requireAuthentication) {
        return ANONYMOUS_ID;
    }

    const match = authorization && /^Bearer (htp_a2a_[\w-]{43})$/iu.exec(authorization);

    if (!match) {
        return json({ error: 'Unauthorized' }, 401);
    }

    const received = Buffer.from(digest(match[1]), 'hex');
    const caller = metadata.callers.find((candidate) =>
        timingSafeEqual(received, Buffer.from(candidate.digest, 'hex')),
    );

    if (!caller || caller.revoked) {
        return json({ error: 'Unauthorized' }, 401);
    }

    return caller.agentIds.includes(agentId) ? caller.id : json({ error: 'Not found' }, 404);
}
