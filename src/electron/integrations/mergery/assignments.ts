import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { MERGERY_INPUT_LIMIT, type MergeryJob } from '../../../shared/mergery.js';
import { request } from './protocol.js';
import { type Profile, inbox, type members, type mention } from './schemas.js';

function assignmentInput(
    input: { context?: unknown[] } & Record<string, unknown>,
    optional: Record<string, unknown> = {},
): string {
    const { context, ...request } = input;
    const full = JSON.stringify({ ...request, ...optional });
    const base = full.length <= MERGERY_INPUT_LIMIT ? full : JSON.stringify(request);

    if (!context || base.length > MERGERY_INPUT_LIMIT) {
        return base;
    }

    const items: string[] = [];
    let remaining = MERGERY_INPUT_LIMIT - base.length - ',"context":[]'.length;

    for (let index = context.length - 1; index >= 0; index--) {
        const item = JSON.stringify(context[index]);
        const size = item.length + (items.length ? 1 : 0);

        if (size > remaining) {
            break;
        }

        items.push(item);
        remaining -= size;
    }

    return remaining < 0 ? base : `${base.slice(0, -1)},"context":[${items.toReversed().join(',')}]}`;
}

function generalAssignment(
    post: z.infer<typeof mention>,
    chat: z.infer<typeof mention>[],
    roster: z.infer<typeof members> | undefined,
): string {
    const sender = (id: string) => roster?.find((member) => member.id === id)?.name ?? id;
    const index = chat.findIndex(({ id }) => id === post.id);
    const earlier =
        index >= 0
            ? chat.slice(0, index)
            : chat.filter(({ at }) => at !== undefined && post.at !== undefined && at < post.at);

    return assignmentInput({
        text: post.text,
        from: sender(post.author),
        viaA2A: post.viaA2A === true,
        context: post.viaA2A ? undefined : earlier.map(({ author, text }) => ({ from: sender(author), text })),
    });
}

export type Job = MergeryJob & { input: string; revision?: string; submissionId: string; conversation?: string };

export function publicJob(job?: Job): MergeryJob | undefined {
    if (job) {
        return {
            id: job.id,
            source: job.source,
            text: job.text,
            stage: job.stage,
            sessionId: job.sessionId,
            draft: job.draft,
        };
    }

    return undefined;
}

export async function discoverAssignment(
    saved: Profile,
    room: z.infer<typeof inbox>,
    seen: ReadonlySet<string>,
    signal: AbortSignal,
): Promise<Job | undefined> {
    const sender = (id: string | undefined) => room.members?.find((member) => member.id === id)?.name;
    let job: Job | undefined;
    const directs = (room.chat ?? []).filter(
        (post) => post.author !== saved.actor && post.mentions?.includes(saved.actor),
    );
    const next = directs.find(
        (post) => !seen.has(post.id) && !['closed', 'completed'].includes(post.progress?.[saved.actor]?.phase ?? ''),
    );

    if (next) {
        await request(saved.login, { op: 'progress', phase: 'approval', request: next.id }, signal);
        job = {
            id: next.id,
            conversation: JSON.stringify(['general', next.author, next.viaA2A === true]),
            source: 'General',
            stage:
                saved.preferences.autoApprove && !next.viaA2A && !next.progress?.[saved.actor] ? 'working' : 'review',
            text: next.text,
            input: generalAssignment(next, room.chat ?? [], room.members),
            submissionId: randomUUID(),
        };
    }

    const last = next?.id ?? room.newPosts?.at(-1);

    if (last) {
        await request(saved.login, { op: 'room', listening: true, context: [last] }, signal);
    }

    if (!job) {
        const pending = inbox.parse(await request(saved.login, { op: 'room', pendingMentions: true }, signal));
        const retained = pending.pendingMentions?.find(({ id }) => !seen.has(id));

        if (retained) {
            job = {
                id: retained.id,
                conversation: JSON.stringify(['general', retained.author, retained.viaA2A === true]),
                source: 'General',
                stage: 'review',
                text: retained.text,
                input: generalAssignment(retained, room.chat ?? [], room.members ?? pending.members),
                submissionId: randomUUID(),
            };
        }
    }

    const item = room.items?.find(({ request, delivery, status }) => !delivery && !status && !seen.has(request));

    if (!job && item) {
        const preview =
            room.work?.request === item.request
                ? room
                : inbox.parse(await request(saved.login, { op: 'room', inbox: true, request: item.request }, signal));
        const { work, phase } = preview;

        if (work && !work.delivery && work.request === item.request) {
            const { message, detail, context, objective, summary, pinned, dependencies } = work;
            const autoStart = saved.preferences.autoApprove && !phase && !message.viaA2A;

            if (autoStart) {
                await request(
                    saved.login,
                    { op: 'progress', phase: 'approval', request: work.request, revision: work.revision },
                    signal,
                );
            }

            job = {
                id: work.request,
                revision: work.revision,
                conversation: work.thread ? JSON.stringify(['thread', work.thread]) : undefined,
                source: 'Thread',
                stage: autoStart ? 'working' : 'review',
                text: message.text,
                input: assignmentInput(
                    { from: sender(work.from), viaA2A: message.viaA2A === true, message, objective, context },
                    { detail, summary, pinned, dependencies },
                ),
                submissionId: randomUUID(),
            };
        }
    }

    return job;
}
