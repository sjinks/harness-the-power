import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AppSettings } from '../shared/protocol.js';

const DEFAULTS: AppSettings = {
    recentWorkspaces: [],
    trustedWorkspaces: [],
    permissionPreset: 'manual',
};

const MAX_RECENT = 20;

/** Small JSON settings file in the data directory. Only presentation defaults live here; sessions live in Mastra storage. */
export class SettingsStore {
    readonly #file: string;
    #value: AppSettings;
    readonly #listeners = new Set<(settings: AppSettings) => void>();

    constructor(file: string) {
        this.#file = file;
        this.#value = { ...DEFAULTS, ...this.#read() };
    }

    #read(): Partial<AppSettings> {
        if (!existsSync(this.#file)) {
            return {};
        }
        try {
            return JSON.parse(readFileSync(this.#file, 'utf8')) as Partial<AppSettings>;
        } catch {
            return {};
        }
    }

    get(): AppSettings {
        return this.#value;
    }

    update(patch: Partial<AppSettings>): AppSettings {
        this.#value = { ...this.#value, ...patch };
        mkdirSync(dirname(this.#file), { recursive: true });
        const temporary = `${this.#file}.tmp`;
        writeFileSync(temporary, JSON.stringify(this.#value, null, 4));
        renameSync(temporary, this.#file);
        for (const listener of this.#listeners) {
            listener(this.#value);
        }
        return this.#value;
    }

    rememberWorkspace(path: string): void {
        const recent = [path, ...this.#value.recentWorkspaces.filter((entry) => entry !== path)];
        this.update({ recentWorkspaces: recent.slice(0, MAX_RECENT) });
    }

    forgetWorkspace(path: string): void {
        this.update({ recentWorkspaces: this.#value.recentWorkspaces.filter((entry) => entry !== path) });
    }

    onChange(listener: (settings: AppSettings) => void): () => void {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }
}
