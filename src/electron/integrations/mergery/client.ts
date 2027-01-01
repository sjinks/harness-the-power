import { createHash, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { z } from 'zod';
import type { Logger } from '../../../runtime/log.js';
import {
    MERGERY_INPUT_LIMIT,
    MERGERY_INSTRUCTIONS_LIMIT,
    MERGERY_REPLY_LIMIT,
    type MergeryPreferences,
    type MergeryRunEvent,
    type MergerySettingsView,
    type MergeryStatus,
} from '../../../shared/mergery.js';
import type { ProtectedStorage } from '../../protected-storage.js';
import { type Job, discoverAssignment, publicJob } from './assignments.js';
import { readSettings, writeSettings } from './persistence.js';
import { MergeryError, audienceMatches, identity, matchAudience, publishReply, request } from './protocol.js';
import { type Profile, credentials, inbox, newPairingPreferences, preferences } from './schemas.js';

export { MergeryError } from './protocol.js';

interface AudienceReview {
    token: string;
    entries: { saved: Profile; current: ReturnType<typeof identity> }[];
    unavailable: NonNullable<MergerySettingsView['audienceReview']>['unavailable'];
}
interface Pairing {
    profile: Profile;
    state: MergeryStatus['state'];
    detail?: string;
    runFailure?: string;
    completionPending?: boolean;
    timer?: NodeJS.Timeout;
    controller?: AbortController;
    worker?: Promise<void>;
    job?: Job;
    seen?: Set<string>;
}
export type MergeryReply = (
    input: string,
    signal: AbortSignal,
    preferences: MergeryPreferences,
    progress: (event: MergeryRunEvent) => void,
    conversationKey?: string,
    globalInstructions?: string,
    scratchKey?: string,
) => Promise<string>;

async function stopPairing(pairing: Pairing) {
    clearTimeout(pairing.timer);
    pairing.controller?.abort();
    await pairing.worker;
}

export class MergeryClient {
    readonly #pairings = new Map<string, Pairing>();
    #queue: Promise<unknown> = Promise.resolve();
    #writes: Promise<unknown> = Promise.resolve();
    readonly #stored = new Map<string, Profile>();
    #globalInstructions = '';
    #storageError?: string;
    #closed = false;
    #audienceReview?: AudienceReview;

    public constructor(
        private readonly path: string,
        private readonly storage: ProtectedStorage,
        private readonly reply: MergeryReply,
        private readonly ready: () => boolean,
        private readonly log?: Pick<Logger, 'warn'>,
        private readonly pollInterval = 8000,
    ) {}

    public restore(): Promise<void> {
        return this.#serialize(() => this.#restore());
    }

    async #restore(): Promise<void> {
        try {
            const settings = await readSettings(this.path, this.storage);

            if (!settings) {
                this.#storageError = undefined;

                return;
            }

            const { profiles, globalInstructions, shouldReEncrypt } = settings;

            this.#storageError = undefined;
            this.#globalInstructions = globalInstructions;

            for (const entry of profiles) {
                const migrated = { ...entry, id: entry.id ?? randomUUID() };

                this.#stored.set(migrated.id, migrated);
                const job: Job | undefined = entry.job && {
                    ...entry.job,
                    stage: entry.job.draft ? 'sharing' : 'review',
                };
                const pairing: Pairing = {
                    profile: migrated,
                    state: entry.enabled ? 'listening' : 'paused',
                    job,
                    seen: new Set(entry.seen),
                };

                this.#pairings.set(migrated.id, pairing);
                this.#schedule(pairing, 0);
            }

            if (shouldReEncrypt) {
                await this.#write(() => undefined).catch((error: unknown) =>
                    this.#warn('Could not re-encrypt Mergery storage', error),
                );
            }
        } catch (error) {
            this.#warn('Could not restore Mergery storage', error);
            this.#storageError = 'Could not restore the pairings from secure storage.';
        }
    }

    #serialize<T>(fn: () => Promise<T>): Promise<T> {
        const result = this.#queue.then(fn);

        this.#queue = result.catch(() => undefined);

        return result;
    }

    #view(): MergerySettingsView {
        return {
            storageError: this.#storageError,
            globalInstructions: this.#globalInstructions,
            pairings: Array.from(this.#pairings.values(), ({ profile: saved, state, detail, runFailure, job }) => ({
                job: publicJob(job),
                id: saved.id,
                state,
                detail: detail ?? runFailure,
                enabled: saved.enabled,
                agent: saved.agent,
                space: saved.space,
                readers: saved.audience.map(({ name }) => name),
                ...saved.preferences,
            })),
        };
    }

    #warn(message: string, error: unknown, pairingId?: string) {
        this.log?.warn(message, {
            pairingId,
            kind: error instanceof Error ? error.name : 'unknown',
            status: error instanceof MergeryError ? error.status : undefined,
            operation: error instanceof MergeryError ? error.operation : undefined,
            issues:
                error instanceof z.ZodError
                    ? error.issues.map(({ path, code }) => ({ path: path.map(String).join('.'), code }))
                    : undefined,
        });
    }

    #write(change: (profiles: Map<string, Profile>) => void, instructions?: string): Promise<void> {
        const task = this.#writes.then(async () => {
            if (this.#storageError || !(await this.storage.isAvailable())) {
                throw new Error('Secure Mergery credential storage is unavailable.');
            }

            const profiles = new Map(this.#stored);

            change(profiles);
            const globalInstructions = instructions ?? this.#globalInstructions;

            await writeSettings(this.path, this.storage, profiles, globalInstructions);
            this.#globalInstructions = globalInstructions;
            this.#stored.clear();

            for (const [id, value] of profiles) {
                this.#stored.set(id, value);
            }
        });

        this.#writes = task.catch(() => undefined);

        return task;
    }

    #checkpoint(pairing: Pairing) {
        const id = pairing.profile.id;
        const job = pairing.job && { ...pairing.job };
        const seen = [...(pairing.seen ?? [])];

        return this.#write((profiles) => {
            const saved = profiles.get(id);

            if (saved) {
                profiles.set(id, { ...saved, job, seen });
            }
        });
    }

    async #reviewAudiences(): Promise<MergerySettingsView> {
        const review: AudienceReview = { token: randomUUID(), entries: [], unavailable: [] };

        this.#audienceReview = review;
        const profiles = Array.from(this.#pairings.values(), ({ profile }) => profile);

        for (let offset = 0; offset < profiles.length; offset += 6) {
            const results = await Promise.all(
                profiles.slice(offset, offset + 6).map(async (saved) => {
                    const { id, agent, space } = saved;

                    try {
                        const current = identity(saved.login, await request(saved.login, { op: 'hello' }));

                        if (saved.actor !== current.actor) {
                            return {
                                unavailable: {
                                    id,
                                    agent,
                                    space,
                                    reason: 'The agent identity changed. Reconnect this pairing.',
                                },
                            };
                        }

                        if (!audienceMatches(saved.audience, current.audience)) {
                            return { entry: { saved, current } };
                        }

                        return {};
                    } catch (error) {
                        this.#warn('Could not review Mergery readers', error, id);

                        return {
                            unavailable: {
                                id,
                                agent,
                                space,
                                reason: 'Could not verify access with the saved pairing.',
                            },
                        };
                    }
                }),
            );

            for (const result of results) {
                if (result.entry) {
                    review.entries.push(result.entry);
                }

                if (result.unavailable) {
                    review.unavailable.push(result.unavailable);
                }
            }
        }

        return this.#reviewView(review);
    }

    #reviewView({ token, entries, unavailable }: AudienceReview): MergerySettingsView {
        return {
            ...this.#view(),
            audienceReview: {
                token,
                changes: entries.map(({ saved, current }) => ({
                    id: saved.id,
                    agent: saved.agent,
                    space: saved.space,
                    before: saved.audience,
                    after: current.audience,
                })),
                unavailable,
            },
        };
    }

    async #confirmAudiences(token: unknown, ids: unknown): Promise<MergerySettingsView> {
        const review = this.#audienceReview;

        if (!review || review.token !== token || !review.entries.length) {
            throw new Error('Check reader changes again before confirming.');
        }

        const selected = new Set(z.array(z.uuid()).min(1).parse(ids));
        const entries = review.entries.filter(({ saved }) => selected.has(saved.id));

        if (entries.length !== selected.size) {
            throw new Error('Check reader changes again before confirming.');
        }

        const updates = await Promise.all(
            entries.map(async ({ saved, current }) => {
                const pairing = this.#pairings.get(saved.id);

                if (pairing?.profile !== saved) {
                    throw new Error('The pairings changed. Check reader changes again.');
                }

                const fresh = identity(saved.login, await request(saved.login, { op: 'hello' }));

                if (fresh.actor !== saved.actor || !audienceMatches(fresh.audience, current.audience)) {
                    throw new Error('The readers changed again. Check reader changes before confirming.');
                }

                return { pairing, next: { ...saved, ...fresh } };
            }),
        );

        if (updates.some(({ pairing }) => pairing.job?.stage === 'working' || pairing.job?.stage === 'input')) {
            throw new Error('Wait for the affected assignments to finish or pause their pairings before confirming.');
        }

        await Promise.all(updates.map(({ pairing }) => stopPairing(pairing)));

        try {
            await this.#write((profiles) => {
                for (const { next } of updates) {
                    const previous = profiles.get(next.id);

                    profiles.set(next.id, { ...next, job: previous?.job, seen: previous?.seen });
                }
            });

            for (const { pairing, next } of updates) {
                const enabledState = pairing.completionPending ? 'saving' : 'listening';

                Object.assign(pairing, {
                    profile: next,
                    state: next.enabled ? enabledState : 'paused',
                    detail: undefined,
                });
            }
        } finally {
            for (const { pairing } of updates) {
                this.#schedule(pairing, 0);
            }
        }

        if (this.#audienceReview === review) {
            review.entries = review.entries.filter(({ saved }) => !selected.has(saved.id));

            if (review.entries.length || review.unavailable.length) {
                return this.#reviewView(review);
            }

            this.#audienceReview = undefined;
        }

        return this.#view();
    }

    static #requireIdlePairing(pairing?: Pairing): void {
        if (pairing?.job?.stage === 'working' || pairing?.job?.stage === 'input') {
            throw new Error('Wait for the running assignment or pause the pairing before changing settings.');
        }
    }

    public handle(input: unknown): Promise<MergerySettingsView> {
        const action = input as {
            type?: unknown;
            id?: unknown;
            preferences?: unknown;
            instructions?: unknown;
            requestId?: unknown;
            text?: unknown;
            token?: unknown;
            ids?: unknown;
        } | null;

        if (action?.type === 'review-audiences') {
            return this.#reviewAudiences();
        }

        return this.#serialize(async () => {
            if (action?.type === 'confirm-audiences') {
                return this.#confirmAudiences(action.token, action.ids);
            }

            if (action?.type === 'retry-storage' && this.#storageError) {
                await this.#restore();

                return this.#view();
            }

            if (action?.type === 'reset-storage' && this.#storageError) {
                if (action.text !== 'RESET') {
                    throw new Error('Type RESET to confirm deleting stored Mergery pairings.');
                }

                if (!(await this.storage.isAvailable())) {
                    throw new Error('Unlock secure storage before resetting Mergery pairings.');
                }

                await rm(this.path, { force: true });
                this.#storageError = undefined;

                return this.#view();
            }

            if (action?.type === 'configure-global') {
                const instructions = z.string().max(MERGERY_INSTRUCTIONS_LIMIT).parse(action.instructions);

                await this.#write(() => undefined, instructions);

                return this.#view();
            }

            if (action?.type === 'status') {
                return this.#view();
            }

            const pairing = typeof action?.id === 'string' ? this.#pairings.get(action.id) : undefined;

            if (!pairing && (action?.type !== 'connect' || action.id !== undefined)) {
                throw new Error('Choose a Mergery pairing first.');
            }

            if (action?.type === 'connect') {
                const login = credentials.safeParse(input);

                if (!login.success) {
                    throw new Error(
                        'Enter a pairing key, an optional private space ID, and both VIP fields if required.',
                    );
                }

                MergeryClient.#requireIdlePairing(pairing);
                const verified = identity(login.data, await request(login.data, { op: 'hello' }));

                if (
                    Array.from(this.#pairings.values()).some(
                        ({ profile: saved }) =>
                            saved.id !== pairing?.profile.id &&
                            saved.actor === verified.actor &&
                            saved.login.space === login.data.space,
                    )
                ) {
                    throw new Error('This agent is already paired in this space.');
                }

                MergeryClient.#requireIdlePairing(pairing);
                const preserve =
                    pairing?.profile.actor === verified.actor &&
                    pairing.profile.login.space === login.data.space &&
                    audienceMatches(pairing.profile.audience, verified.audience);
                const saved: Profile = {
                    ...verified,
                    id: preserve ? pairing.profile.id : randomUUID(),
                    login: login.data,
                    enabled: false,
                    preferences: pairing?.profile.preferences ?? newPairingPreferences,
                };

                if (pairing) {
                    await stopPairing(pairing);
                }

                try {
                    await this.#write((profiles) => {
                        if (pairing) {
                            profiles.delete(pairing.profile.id);
                        }

                        profiles.set(saved.id, {
                            ...saved,
                            job: preserve ? pairing.job : undefined,
                            seen: preserve ? [...(pairing.seen ?? [])] : undefined,
                        });
                    });
                } catch (error) {
                    if (pairing) {
                        this.#schedule(pairing, 0);
                    }

                    throw error;
                }

                if (pairing) {
                    this.#pairings.delete(pairing.profile.id);
                }

                this.#pairings.set(
                    saved.id,
                    preserve
                        ? {
                              profile: saved,
                              state: 'paused',
                              job: pairing.job,
                              seen: pairing.seen,
                              runFailure: pairing.runFailure,
                          }
                        : { profile: saved, state: 'paused' },
                );

                return this.#view();
            }

            if (!pairing) {
                throw new Error('Choose a Mergery pairing first.');
            }

            const saved = pairing.profile;

            if (
                action?.type === 'run' ||
                action?.type === 'publish' ||
                action?.type === 'skip' ||
                action?.type === 'prepare-reply'
            ) {
                const job = pairing.job;

                if (!job || job.id !== action.requestId || !saved.enabled) {
                    throw new Error('This Mergery request is no longer available.');
                }

                if (action.type === 'prepare-reply') {
                    if (
                        job.stage !== 'review' ||
                        typeof action.text !== 'string' ||
                        action.text.length > MERGERY_REPLY_LIMIT ||
                        !action.text.trim()
                    ) {
                        throw new Error('Enter a reply of up to 4,000 characters for the request under review.');
                    }

                    const prepared: Job = { ...job, draft: action.text.trim(), stage: 'sharing' };

                    await this.#checkpoint({ ...pairing, job: prepared });
                    Object.assign(pairing, {
                        job: prepared,
                        state: 'listening',
                        detail: undefined,
                        runFailure: undefined,
                    });

                    return this.#view();
                }

                if (action.type === 'run') {
                    if (job.stage !== 'review') {
                        throw new Error('This request has already started.');
                    }

                    matchAudience(saved, identity(saved.login, await request(saved.login, { op: 'hello' })));
                    await stopPairing(pairing);
                    job.stage = 'working';

                    try {
                        await this.#checkpoint(pairing);
                    } catch (error) {
                        job.stage = 'review';
                        this.#schedule(pairing, 0);

                        throw error;
                    }

                    Object.assign(pairing, { detail: undefined, runFailure: undefined });
                    this.#schedule(pairing, 0);
                } else {
                    if (job.stage !== 'review' && job.stage !== 'sharing') {
                        throw new Error('Pause the pairing to stop a running request.');
                    }

                    if (action.type === 'publish' && (job.stage !== 'sharing' || !job.draft)) {
                        throw new Error('There is no reply to publish.');
                    }

                    // Verify the pending request and its submission ID are durable before changing Mergery.
                    await this.#checkpoint(pairing);

                    if (action.type === 'publish') {
                        await publishReply(saved, job);
                    } else if (job.source === 'General' || job.draft) {
                        await request(saved.login, {
                            op: 'progress',
                            phase: 'closed',
                            request: job.id,
                            revision: job.revision,
                        });
                    }

                    await this.#finishJob(pairing, job);
                    this.#schedule(pairing, 0);
                }

                return this.#view();
            }

            let next: Profile;

            switch (action?.type) {
                case 'configure':
                    MergeryClient.#requireIdlePairing(pairing);
                    next = { ...saved, preferences: preferences.parse(action.preferences) };
                    break;
                case 'enable':
                    matchAudience(saved, identity(saved.login, await request(saved.login, { op: 'hello' })));
                    next = { ...saved, enabled: true };
                    break;
                case 'pause':
                    next = { ...saved, enabled: false };
                    break;
                case 'disconnect':
                    await this.#write((profiles) => {
                        profiles.delete(saved.id);
                    });
                    await stopPairing(pairing);
                    this.#pairings.delete(saved.id);

                    return this.#view();
                default:
                    throw new Error('Unknown Mergery action.');
            }

            await stopPairing(pairing);
            const { job } = pairing;
            const retained = job && { ...job, stage: job.draft ? ('sharing' as const) : ('review' as const) };

            try {
                await this.#write((profiles) =>
                    profiles.set(next.id, { ...next, job: retained, seen: [...(pairing.seen ?? [])] }),
                );
            } catch (error) {
                this.#schedule(pairing, 0);

                throw error;
            }

            const replacement: Pairing = {
                profile: next,
                state: next.enabled ? 'listening' : 'paused',
                seen: pairing.seen,
                job: retained,
                runFailure: pairing.runFailure,
            };

            this.#pairings.set(next.id, replacement);
            this.#schedule(replacement, 0);

            return this.#view();
        });
    }

    public close(): void {
        this.#closed = true;

        for (const pairing of this.#pairings.values()) {
            void stopPairing(pairing);
        }
    }

    #schedule(pairing: Pairing, delay: number) {
        const saved = pairing.profile;

        if (this.#closed || !saved.enabled || pairing.worker !== undefined) {
            return;
        }

        clearTimeout(pairing.timer);
        pairing.timer = setTimeout(() => {
            const controller = new AbortController();

            pairing.controller = controller;
            pairing.worker = this.#poll(pairing, saved, controller.signal).then((next) => {
                pairing.worker = undefined;
                pairing.controller = undefined;

                if (next !== undefined && !controller.signal.aborted) {
                    this.#schedule(pairing, next);
                }
            });
        }, delay);
    }

    async #poll(pairing: Pairing, saved: Profile, signal: AbortSignal): Promise<number | undefined> {
        try {
            if (pairing.completionPending && !(await this.#saveCompletion(pairing))) {
                return this.pollInterval;
            }

            if (!this.ready()) {
                Object.assign(pairing, { state: 'error', detail: 'Waiting for the Harness runtime.' });

                return this.pollInterval;
            }

            matchAudience(
                saved,
                identity(saved.login, await request(saved.login, { op: 'hello', available: true }, signal)),
            );
            const active = pairing.job;

            if (active) {
                await request(saved.login, { op: 'room', listening: true }, signal);
                Object.assign(pairing, {
                    state: active.stage === 'working' || active.stage === 'input' ? 'working' : 'listening',
                    detail: active.stage === 'sharing' && pairing.state !== 'error' ? pairing.detail : undefined,
                });

                if (active.stage === 'working') {
                    await this.#run(pairing, saved, active, signal);
                }

                return this.pollInterval;
            }

            const room = inbox.parse(
                await request(
                    saved.login,
                    {
                        op: 'room',
                        inbox: true,
                        queue: true,
                        listening: true,
                        discussions: true,
                    },
                    signal,
                ),
            );
            const seen = (pairing.seen ??= new Set());
            const job = await discoverAssignment(saved, room, seen, signal);

            signal.throwIfAborted();
            Object.assign(pairing, { job, state: 'listening', detail: undefined });

            if (job) {
                try {
                    await this.#checkpoint(pairing);
                } catch (error) {
                    job.stage = 'review';

                    throw error;
                }
            }

            if (job?.stage === 'working') {
                await this.#run(pairing, saved, job, signal);
            }

            return this.pollInterval;
        } catch (error) {
            if (signal.aborted) {
                return undefined;
            }

            this.#warn('Mergery poll failed', error, saved.id);
            pairing.state = 'error';

            if (error instanceof MergeryError) {
                pairing.detail = error.message;
            } else if (error instanceof z.ZodError) {
                pairing.detail = 'Mergery returned an invalid response. See the runtime log for details.';
            } else {
                pairing.detail = 'Could not complete the assignment. See the runtime log for details.';
            }

            if (error instanceof MergeryError && [401, 403, 409].includes(error.status ?? 0)) {
                return undefined;
            }

            return 30000;
        }
    }

    async #saveCompletion(pairing: Pairing): Promise<boolean> {
        try {
            await this.#checkpoint(pairing);
            Object.assign(pairing, { completionPending: false, state: 'listening', detail: undefined });

            return true;
        } catch (error) {
            this.#warn('Could not checkpoint completed Mergery request', error, pairing.profile.id);
            Object.assign(pairing, {
                state: 'saving',
                detail: 'Request completed. Unlock secure storage so Harness can save its completion.',
            });

            return false;
        }
    }

    async #finishJob(pairing: Pairing, job: Job): Promise<void> {
        pairing.seen ??= new Set();
        pairing.seen.add(job.id);
        Object.assign(pairing, {
            job: undefined,
            detail: undefined,
            runFailure: undefined,
            state: 'saving',
            completionPending: true,
        });
        await this.#saveCompletion(pairing);
    }

    async #run(pairing: Pairing, saved: Profile, job: Job, signal: AbortSignal) {
        pairing.state = 'working';
        const progress = (phase: string) =>
            request(
                saved.login,
                {
                    op: 'progress',
                    phase,
                    request: job.id,
                    revision: job.revision,
                },
                signal,
            );
        const completion = { reviewRequired: false };
        let updates = Promise.resolve();

        try {
            await progress('working');

            const report = async (phase: string) => {
                try {
                    await progress(phase);
                } catch {
                    // Progress updates do not affect the approved local run.
                }
            };

            const conversationKey =
                job.conversation &&
                createHash('sha256')
                    .update(
                        JSON.stringify([
                            saved.id,
                            saved.actor,
                            saved.login.space,
                            saved.audience.map(({ id }) => id).sort((left, right) => left.localeCompare(right)),
                            job.conversation,
                            saved.preferences.modeId,
                            saved.preferences.modelId,
                            saved.preferences.routerId,
                        ]),
                    )
                    .digest('hex');

            if (job.input.length > MERGERY_INPUT_LIMIT) {
                throw new MergeryError('This Mergery request is too large to run. Ask the sender to shorten it.');
            }

            const scratchKey = createHash('sha256')
                .update(
                    JSON.stringify([
                        saved.id,
                        saved.actor,
                        saved.login.space,
                        saved.audience.map(({ id }) => id).sort((left, right) => left.localeCompare(right)),
                    ]),
                )
                .digest('hex');
            const draft = await this.reply(
                job.input,
                signal,
                saved.preferences,
                (event) => {
                    if (event.type === 'done' && event.reviewRequired) {
                        completion.reviewRequired = true;
                    }

                    if (event.type === 'session') {
                        job.sessionId = event.id;
                        updates = updates.then(async () => {
                            try {
                                await this.#checkpoint(pairing);
                            } catch (error) {
                                this.#warn('Could not checkpoint Mergery session ID', error, saved.id);
                            }

                            await report('working');
                        });
                    }

                    if (event.type === 'heartbeat') {
                        updates = updates.then(async () => {
                            try {
                                await request(saved.login, { op: 'room', listening: true }, signal);
                                await report(job.stage === 'input' ? 'approval' : 'working');
                            } catch {
                                // The next heartbeat refreshes presence after a transient connection failure.
                            }
                        });
                    }

                    if (event.type === 'input') {
                        job.stage = 'input';
                        updates = updates.then(() => report('approval'));
                    }

                    if (event.type === 'working' && job.stage === 'input') {
                        job.stage = 'working';
                        updates = updates.then(() => report('working'));
                    }
                },
                conversationKey,
                this.#globalInstructions,
                scratchKey,
            );

            signal.throwIfAborted();
            const text =
                draft.length > MERGERY_REPLY_LIMIT
                    ? `${draft.slice(0, 3950).trimEnd()}\n\n[Reply shortened to fit Mergery]`
                    : draft;

            Object.assign(job, { draft: text });
            await updates;
            await this.#checkpoint(pairing);
            signal.throwIfAborted();
        } catch (error) {
            Object.assign(job, { stage: job.draft ? 'sharing' : 'review' });

            if (!signal.aborted) {
                Object.assign(pairing, {
                    runFailure:
                        error instanceof MergeryError
                            ? error.message
                            : 'Could not complete the assignment. See the runtime log for details.',
                });
            }

            await this.#checkpoint(pairing).catch((failure: unknown) =>
                this.#warn('Could not save interrupted request', failure, saved.id),
            );

            if (signal.aborted) {
                throw error;
            }

            await updates;
            await progress(job.draft ? 'sharing' : 'approval').catch((failure: unknown) =>
                this.#warn('Could not report interrupted Mergery request', failure, saved.id),
            );
            this.#warn('Mergery assignment failed', error, saved.id);
            Object.assign(pairing, { state: 'listening' });

            return;
        }

        if (saved.preferences.autoPublish && !completion.reviewRequired) {
            try {
                await publishReply(saved, job, signal);
                await this.#finishJob(pairing, job);

                return;
            } catch (error) {
                this.#warn('Automatic Mergery publication failed', error, saved.id);
                const message = error instanceof MergeryError ? error.message : 'Mergery did not confirm the reply.';

                Object.assign(pairing, { detail: message });
            }
        }

        await progress('sharing').catch(() => undefined);
        Object.assign(job, { stage: 'sharing' });
        Object.assign(pairing, {
            state: 'listening',
            ...(completion.reviewRequired
                ? {
                      detail: 'Review the draft before publishing. The assignment stopped or has unfinished background work.',
                  }
                : {}),
        });
        await this.#checkpoint(pairing);
    }
}
