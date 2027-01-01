import { readFile, rm } from 'node:fs/promises';
import { type ProtectedStorage, writeEncryptedFile } from '../../protected-storage.js';
import { type Profile, persistedSettings } from './schemas.js';

export async function readSettings(path: string, storage: ProtectedStorage) {
    const data = await readFile(path).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error;
        }

        return undefined;
    });

    if (!data) {
        return undefined;
    }

    if (!(await storage.isAvailable())) {
        throw new Error();
    }

    const { result, shouldReEncrypt } = await storage.decrypt(data);
    const saved: unknown = JSON.parse(result);
    const { profiles, globalInstructions } = persistedSettings.parse(
        saved && typeof saved === 'object' && 'profiles' in saved
            ? saved
            : { profiles: Array.isArray(saved) ? saved : [saved] },
    );

    return { profiles, globalInstructions, shouldReEncrypt };
}

export async function writeSettings(
    path: string,
    storage: ProtectedStorage,
    profiles: ReadonlyMap<string, Profile>,
    globalInstructions: string,
): Promise<void> {
    if (profiles.size || globalInstructions) {
        const settings = { profiles: [...profiles.values()], globalInstructions };

        await writeEncryptedFile(path, await storage.encrypt(JSON.stringify(settings)));
    } else {
        await rm(path, { force: true });
    }
}
