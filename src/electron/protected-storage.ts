import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';

export interface ProtectedStorage {
    isAvailable(): Promise<boolean>;
    encrypt(text: string): Promise<Buffer>;
    decrypt(data: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
}

export async function writeEncryptedFile(path: string, data: Buffer): Promise<void> {
    const temp = `${path}.${randomUUID()}.tmp`;

    try {
        await writeFile(temp, data, { mode: 0o600, flag: 'wx' });
        await rename(temp, path);
    } finally {
        await rm(temp, { force: true });
    }
}
