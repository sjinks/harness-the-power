import type { SandboxBackendRegistry, SandboxBinding, SandboxContext, SandboxOwner } from './registry.js';
import { CHAT_SANDBOX_SETTING, type SandboxProfileSelection } from './selection.js';

// Mastra rebuilds its controller entry for forked transcripts. This independent
// host-owned context entry retains the owning chat and its live setting reader.
export const SANDBOX_OWNER_CONTEXT = 'htpSandboxOwner';

interface SandboxSelectionSource {
    readonly threadId?: string | null;
    readonly sandboxThreadId?: string;
    getThreadSetting?: (key: string) => Promise<unknown>;
}

interface ChatBinding {
    readonly profileId: string | null;
    readonly binding: SandboxBinding;
}

interface RequestBinding {
    readonly threadId?: string;
    readonly generation: number;
    readonly pending: Promise<SandboxBinding>;
}

/** One default binding and independent chat overrides for a single controller generation. */
export class WorkspaceSandboxBindings {
    public readonly default: SandboxBinding;
    readonly #overrides = new Map<string, ChatBinding>();
    readonly #generations = new Map<string, number>();
    readonly #requests = new WeakMap<object, RequestBinding>();
    #retired = false;

    public constructor(
        private readonly registry: SandboxBackendRegistry,
        private readonly context: Omit<SandboxContext, 'owner'>,
        defaultProfile?: SandboxProfileSelection,
        private readonly profiles?: readonly SandboxProfileSelection[],
    ) {
        this.default = this.#create(defaultProfile, { kind: 'workspace' });
    }

    #create(profile: SandboxProfileSelection | undefined, owner: SandboxOwner): SandboxBinding {
        return this.registry.create(profile?.backendId ?? 'htp.local', { ...this.context, owner }, profile?.config);
    }

    #generation(threadId?: string): number {
        return threadId === undefined ? 0 : (this.#generations.get(threadId) ?? 0);
    }

    #assertCurrent(threadId: string | undefined, generation: number): void {
        if (this.#retired || this.#generation(threadId) !== generation) {
            throw new Error('The sandbox binding was retired or changed. Start a new run.');
        }
    }

    /** Memoize the pair, not two independently selected SDK providers. */
    public resolve(source?: SandboxSelectionSource, request?: object): Promise<SandboxBinding> {
        const threadId = source?.sandboxThreadId ?? source?.threadId ?? undefined;
        const generation = this.#generation(threadId);
        const cached = request && this.#requests.get(request);

        if (cached) {
            if (this.#retired || cached.threadId !== threadId || cached.generation !== generation) {
                return Promise.reject(new Error('The sandbox binding was retired or changed. Start a new run.'));
            }

            return cached.pending;
        }

        const pending = this.#resolve(source, threadId, generation);

        if (request) {
            const entry = { threadId, generation, pending };
            this.#requests.set(request, entry);
            void pending.catch(() => {
                if (
                    !this.#retired &&
                    this.#generation(threadId) === generation &&
                    this.#requests.get(request) === entry
                ) {
                    this.#requests.delete(request);
                }
            });
        }

        return pending;
    }

    async #resolve(
        source: SandboxSelectionSource | undefined,
        threadId: string | undefined,
        generation: number,
    ): Promise<SandboxBinding> {
        this.#assertCurrent(threadId, generation);

        if (!this.profiles || !threadId) {
            return this.default;
        }

        if (!source?.getThreadSetting) {
            throw new Error('The owning chat’s sandbox selection is unavailable.');
        }

        const selection = await source.getThreadSetting(CHAT_SANDBOX_SETTING);
        this.#assertCurrent(threadId, generation);
        const existing = this.#overrides.get(threadId);

        if (selection === undefined || selection === 'workspace') {
            if (existing) {
                throw new Error('The chat’s sandbox selection changed. Release the previous binding first.');
            }

            return this.default;
        }

        const profile = this.profiles.find(({ id }) => id === selection);

        if (selection !== null && !profile) {
            throw new Error('This chat’s sandbox profile is unavailable. Choose an available sandbox.');
        }

        if (existing) {
            if (existing.profileId !== selection) {
                throw new Error('The chat’s sandbox selection changed. Release the previous binding first.');
            }

            return existing.binding;
        }

        const binding = this.#create(profile, { kind: 'chat', threadId });
        this.#overrides.set(threadId, { profileId: profile?.id ?? null, binding });

        return binding;
    }

    public async releaseChat(threadId: string): Promise<void> {
        this.#generations.set(threadId, this.#generation(threadId) + 1);
        const existing = this.#overrides.get(threadId);
        this.#overrides.delete(threadId);

        if (existing) {
            existing.binding.revoke();
            await existing.binding.dispose();
        }
    }

    /** The static SDK workspace still owns disposal of its default binding. */
    public revoke(): void {
        this.#retired = true;
        this.default.revoke();

        for (const { binding } of this.#overrides.values()) {
            binding.revoke();
        }
    }

    public async disposeOverrides(): Promise<void> {
        this.revoke();
        const results = await Promise.allSettled(
            [...this.#overrides.keys()].map((threadId) => this.releaseChat(threadId)),
        );
        const failures: unknown[] = [];

        for (const result of results) {
            if (result.status === 'rejected') {
                failures.push(result.reason);
            }
        }

        if (failures.length) {
            throw new AggregateError(failures, 'Could not dispose all chat sandboxes.');
        }
    }
}
