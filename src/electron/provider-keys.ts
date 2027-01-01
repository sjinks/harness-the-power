import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { ProviderKeyStatus } from '../shared/bridge.js';
import { type ProtectedStorage, writeEncryptedFile } from './protected-storage.js';

const providerId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/u);
const apiKey = z
    .string()
    .trim()
    .min(1)
    .max(16384)
    .regex(/^[^\r\n\0]+$/u);
const providerKeys = z.record(providerId, apiKey);

export class ProviderKeys {
    #queue: Promise<unknown> = Promise.resolve();
    #restored = false;

    public constructor(
        private readonly path: string,
        private readonly storage: ProtectedStorage,
        private readonly onChange: (keys: Record<string, string>) => void,
    ) {}

    #serialize<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.#queue.then(operation);
        this.#queue = result.catch(() => undefined);

        return result;
    }

    async #load(): Promise<Record<string, string>> {
        try {
            const ciphertext = await readFile(this.path).catch((error: unknown) => {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                    return undefined;
                }

                throw error;
            });

            if (!ciphertext) {
                return {};
            }

            if (!(await this.storage.isAvailable())) {
                throw new Error();
            }

            const { result, shouldReEncrypt } = await this.storage.decrypt(ciphertext);
            const keys = providerKeys.parse(JSON.parse(result));

            if (shouldReEncrypt) {
                await this.#save(keys);
            }

            return keys;
        } catch {
            throw new Error('Could not read the saved API keys. Check your system keyring.');
        }
    }

    async #save(keys: Record<string, string>): Promise<void> {
        await writeEncryptedFile(this.path, await this.storage.encrypt(JSON.stringify(keys)));
    }

    public restore(): Promise<void> {
        return this.#serialize(async () => {
            const keys = await this.#load();
            this.#restored = true;

            if (Object.keys(keys).length > 0) {
                this.onChange(keys);
            }
        });
    }

    public status(): Promise<ProviderKeyStatus> {
        return this.#serialize(async () => {
            if (!(await this.storage.isAvailable())) {
                return { available: false, savedProviders: [] };
            }

            const keys = await this.#load();

            if (!this.#restored) {
                this.onChange(keys);
                this.#restored = true;
            }

            return { available: true, savedProviders: Object.keys(keys).sort((a, b) => Number(a > b) - Number(a < b)) };
        });
    }

    public update(provider: unknown, value: unknown): Promise<ProviderKeyStatus> {
        return this.#serialize(async () => {
            const id = providerId.safeParse(provider);
            const key = apiKey.nullable().safeParse(value);

            if (!id.success || !key.success) {
                throw new Error('Choose a provider and enter a valid API key.');
            }

            if (!(await this.storage.isAvailable())) {
                throw new Error('Secure credential storage is unavailable. Unlock or enable your system keyring.');
            }

            const keys = new Map(Object.entries(await this.#load()));

            if (key.data === null) {
                keys.delete(id.data);
            } else {
                keys.set(id.data, key.data);
            }

            const next = Object.fromEntries(keys);

            try {
                await this.#save(next);
            } catch {
                throw new Error('Could not save the API keys in secure storage.');
            }

            this.onChange(next);
            this.#restored = true;

            return { available: true, savedProviders: [...keys.keys()].sort((a, b) => Number(a > b) - Number(a < b)) };
        });
    }
}
