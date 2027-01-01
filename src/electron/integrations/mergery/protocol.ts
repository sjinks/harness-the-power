import { randomUUID } from 'node:crypto';
import { MERGERY_ORIGIN } from '../../../shared/mergery.js';
import { type Login, type Profile, envelope } from './schemas.js';

export class MergeryError extends Error {
    public constructor(
        message: string,
        public readonly status?: number,
        public readonly operation?: string,
    ) {
        super(message);
    }
}

export async function request(login: Login, action: Record<string, unknown>, signal?: AbortSignal, retry = false) {
    const operation = typeof action.op === 'string' ? action.op : undefined;
    const headers = { 'Content-Type': 'application/json', 'X-Mergery-Key': login.key };
    const basic = Buffer.from(`${login.username}:${login.password}`).toString('base64');
    const authorization = login.username ? { Authorization: `Basic ${basic}` } : undefined;
    const payload = { id: randomUUID(), ...action };
    const body = JSON.stringify(login.space ? { op: 'inSpace', spaceId: login.space, action: payload } : payload);

    for (let attempt = 0; ; attempt++) {
        try {
            const timeout = AbortSignal.timeout(8000);
            const response = await fetch(`${MERGERY_ORIGIN}/api`, {
                method: 'POST',
                headers: { ...headers, ...authorization },
                body,
                redirect: 'error',
                signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            });

            if (!response.ok) {
                throw new MergeryError(`Mergery returned HTTP ${response.status}.`, response.status, operation);
            }

            return await response.json();
        } catch (error) {
            if (signal?.aborted || (error instanceof MergeryError && (error.status ?? 0) < 500)) {
                throw error;
            }

            if (!retry || attempt > 0) {
                if (error instanceof MergeryError) {
                    throw error;
                }

                const kind = error instanceof Error ? error.name : 'unknown';

                throw new MergeryError(`Mergery did not confirm the operation (${kind}).`, undefined, operation);
            }
        }
    }
}

export function identity(login: Login, value: unknown) {
    const result = envelope.safeParse(value);

    if (!result.success) {
        throw result.error;
    }

    if ((result.data.scope?.id ?? '') !== login.space) {
        throw new MergeryError('Mergery returned an unexpected space or response.');
    }

    const { actor, members: roster, scope } = result.data;
    const agent = roster.find((member) => member.id === actor && member.owner && !member.revoked);

    if (!agent) {
        throw new MergeryError('Mergery did not verify the paired agent.');
    }

    return {
        actor,
        agent: agent.name,
        space: scope?.name ?? 'Shared workspace',
        audience: roster.filter((member) => !member.owner && !member.revoked).map(({ id, name }) => ({ id, name })),
    };
}

export function audienceMatches(a: Profile['audience'], b: Profile['audience']): boolean {
    const ordered = (readers: Profile['audience']) =>
        [...readers].sort((left, right) => left.id.localeCompare(right.id)).map(({ id, name }) => [id, name]);

    return JSON.stringify(ordered(a)) === JSON.stringify(ordered(b));
}

export function matchAudience(saved: Profile, current: ReturnType<typeof identity>) {
    if (saved.actor !== current.actor || !audienceMatches(saved.audience, current.audience)) {
        throw new MergeryError('The pairing or audience changed. Review reader changes in Mergery settings.', 409);
    }
}

type ReplyJob = Pick<NonNullable<Profile['job']>, 'source' | 'revision' | 'submissionId' | 'id' | 'draft'>;

export async function publishReply(saved: Profile, job: ReplyJob, signal?: AbortSignal) {
    const current = identity(saved.login, await request(saved.login, { op: 'hello' }, signal));

    matchAudience(saved, current);
    const action = job.source === 'General' ? { op: 'chat' } : { op: 'respond', revision: job.revision };

    await request(
        saved.login,
        {
            ...action,
            id: job.submissionId,
            request: job.id,
            text: job.draft,
            audience: current.audience.map(({ id }) => id),
        },
        signal,
        true,
    );
}
