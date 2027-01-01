import { z } from 'zod';
import type { SandboxBackendId } from './registry.js';

export const CHAT_SANDBOX_SETTING = 'htpSandboxProfileId';
export const chatSandboxSelection = z.uuid().nullable();

/** A validated saved profile, independent of its persistence or settings editor. */
export interface SandboxProfileSelection {
    readonly id: string;
    readonly backendId: SandboxBackendId;
    readonly config: unknown;
}
