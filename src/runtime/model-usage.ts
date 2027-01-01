import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ModelUseCounts } from './controller.js';

/** Persists how often each model was picked so the picker can sort by use across restarts. */
export class ModelUsageStore implements ModelUseCounts {
    readonly #file: string;
    public readonly counts: Record<string, number> = {};

    public constructor(file: string) {
        this.#file = file;

        if (existsSync(file)) {
            try {
                const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));

                if (typeof parsed === 'object' && parsed !== null) {
                    for (const [id, count] of Object.entries(parsed)) {
                        if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
                            this.counts[id] = count;
                        }
                    }
                }
            } catch {
                // A corrupt usage file only loses sort order; start fresh.
            }
        }
    }

    public track(modelId: string): void {
        if (!modelId) {
            return;
        }

        this.counts[modelId] = (this.counts[modelId] ?? 0) + 1;

        try {
            mkdirSync(dirname(this.#file), { recursive: true });
            const temporary = `${this.#file}.tmp`;
            writeFileSync(temporary, JSON.stringify(this.counts));
            renameSync(temporary, this.#file);
        } catch {
            // Usage ranking is best effort.
        }
    }
}
