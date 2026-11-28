import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { z } from 'zod';
import type { ChatGptAccess, ChatGptStatus } from '../shared/chatgpt.js';
import {
    ChatGptReauthorizationRequired,
    authorizeChatGpt,
    chatGptRegistration,
    hasChatGptPlan,
    refreshChatGpt,
    revokeChatGpt,
} from './chatgpt-oauth.js';

const profileSchema = z.object({
    hostId: z.string().startsWith('urn:uuid:'),
    activeId: z.string().optional(),
    accounts: z.array(chatGptRegistration.extend({ id: z.uuid(), planSeen: z.boolean() })),
});
type Profile = z.infer<typeof profileSchema>;

interface ProtectedStorage {
    isAvailable(): Promise<boolean>;
    encrypt(text: string): Promise<Buffer>;
    decrypt(data: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
}

export class ChatGptAccounts {
    #profile: Profile | undefined;
    #queue: Promise<unknown> = Promise.resolve();
    #signIn: AbortController | undefined;
    #notice: ChatGptStatus['notice'];

    constructor(
        private readonly path: string,
        private readonly storage: ProtectedStorage,
        private readonly openBrowser: (url: string) => Promise<void>,
        private readonly onChange: (modelsChanged: boolean) => void,
    ) {}

    #serialize<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.#queue.then(operation);
        this.#queue = result.catch(() => undefined);
        return result;
    }

    async #load(): Promise<Profile> {
        if (this.#profile) {
            return this.#profile;
        }
        const ciphertext = await readFile(this.path).catch((error: unknown) => {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                return undefined;
            }
            throw error;
        });
        if (!ciphertext) {
            this.#profile = { hostId: `urn:uuid:${randomUUID()}`, accounts: [] };
            return this.#profile;
        }
        await this.#checkStorage();
        const { result, shouldReEncrypt } = await this.storage.decrypt(ciphertext);
        let decoded: unknown;
        try {
            decoded = JSON.parse(result);
        } catch {
            throw new Error('The saved ChatGPT accounts could not be read.');
        }
        const parsed = profileSchema.safeParse(decoded);
        if (!parsed.success) {
            throw new Error('The saved ChatGPT accounts could not be read.');
        }
        if (shouldReEncrypt) {
            await this.#save(parsed.data);
        }
        this.#profile = parsed.data;
        return this.#profile;
    }

    async #checkStorage(): Promise<void> {
        if (!(await this.storage.isAvailable())) {
            throw new Error(
                'Secure credential storage is unavailable. Unlock or enable your system keyring to sign in.',
            );
        }
    }

    async #save(profile: Profile): Promise<void> {
        await this.#checkStorage();
        const data = await this.storage.encrypt(JSON.stringify(profile));
        const temp = `${this.path}.${randomUUID()}.tmp`;
        try {
            await writeFile(temp, data, { mode: 0o600, flag: 'wx' });
            await rename(temp, this.path);
        } finally {
            await rm(temp, { force: true });
        }
        this.#profile = profile;
    }

    async status(): Promise<ChatGptStatus> {
        const profile = await this.#serialize(() => this.#load());
        return {
            activeId: profile.activeId,
            signingIn: this.#signIn !== undefined,
            notice: this.#notice,
            accounts: profile.accounts.map((account, index) => ({
                id: account.id,
                label: account.email ? `${account.email} · Account ${index + 1}` : `ChatGPT account ${index + 1}`,
                signedIn: account.tokens !== undefined,
                planEnabled: hasChatGptPlan(account),
            })),
        };
    }

    async signIn(id?: string): Promise<void> {
        if (this.#signIn) {
            throw new Error('A ChatGPT sign-in is already in progress.');
        }
        const attempt = new AbortController();
        this.#signIn = attempt;
        this.#notice = undefined;
        try {
            const profile = await this.#serialize(async () => {
                const current = await this.#load();
                await this.#save(current);
                return current;
            });
            const registration = profile.accounts.find((account) => account.id === id);
            if (id && !registration) {
                throw new Error('The selected ChatGPT account could not be found.');
            }
            await authorizeChatGpt({
                hostId: profile.hostId,
                registration,
                openBrowser: this.openBrowser,
                signal: attempt.signal,
                save: (result) =>
                    this.#serialize(async () => {
                        attempt.signal.throwIfAborted();
                        const current = await this.#load();
                        const existing = current.accounts.find((account) => account.clientId === result.clientId);
                        if (existing && existing.subject !== result.subject) {
                            throw new Error('The ChatGPT registration belongs to a different account.');
                        }
                        const planEnabled = hasChatGptPlan(result);
                        const account = {
                            ...result,
                            id: existing?.id ?? randomUUID(),
                            planSeen: (existing?.planSeen ?? false) || planEnabled,
                        };
                        const accounts = existing
                            ? current.accounts.map((saved) => (saved.id === account.id ? account : saved))
                            : [...current.accounts, account];
                        await this.#save({ ...current, activeId: account.id, accounts });
                        if (planEnabled && !existing?.planSeen) {
                            this.#notice = 'plan-enabled';
                        }
                        this.onChange(true);
                    }),
            });
        } finally {
            this.#signIn = undefined;
            this.onChange(false);
        }
    }

    cancel(): void {
        this.#signIn?.abort();
    }

    async select(id: string): Promise<void> {
        await this.#serialize(async () => {
            const profile = await this.#load();
            if (!profile.accounts.some((account) => account.id === id)) {
                throw new Error('The selected ChatGPT account could not be found.');
            }
            await this.#save({ ...profile, activeId: id });
            this.#notice = undefined;
            this.onChange(true);
        });
    }

    async signOut(): Promise<void> {
        await this.#serialize(async () => {
            const profile = await this.#load();
            const account = profile.accounts.find((entry) => entry.id === profile.activeId);
            if (!account?.tokens) {
                return;
            }
            const revoked = await revokeChatGpt(account);
            await this.#replaceAccount(profile, { ...account, tokens: undefined });
            this.#notice = revoked ? undefined : 'revocation-unconfirmed';
            this.onChange(true);
        });
    }

    async access(): Promise<ChatGptAccess | undefined> {
        return this.#serialize(async () => {
            const profile = await this.#load();
            const account = profile.accounts.find((entry) => entry.id === profile.activeId);
            const tokens = account?.tokens;
            if (!account || !tokens || !hasChatGptPlan(account)) {
                return undefined;
            }
            if (tokens.expiresAt > Date.now() + 60_000) {
                return { accountId: account.id, accessToken: tokens.accessToken };
            }
            let refreshed;
            try {
                refreshed = await refreshChatGpt(account);
            } catch (error) {
                if (!(error instanceof ChatGptReauthorizationRequired)) {
                    throw error;
                }
                await this.#replaceAccount(profile, { ...account, tokens: undefined });
                this.#notice = 'reauthorize';
                this.onChange(true);
                return undefined;
            }
            const updated = { ...account, tokens: refreshed };
            await this.#replaceAccount(profile, updated);
            if (!hasChatGptPlan(updated)) {
                this.onChange(true);
                return undefined;
            }
            return { accountId: account.id, accessToken: refreshed.accessToken };
        });
    }

    async #replaceAccount(profile: Profile, account: Profile['accounts'][number]): Promise<void> {
        await this.#save({
            ...profile,
            accounts: profile.accounts.map((saved) => (saved.id === account.id ? account : saved)),
        });
    }
}
