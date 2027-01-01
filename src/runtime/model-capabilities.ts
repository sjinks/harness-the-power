import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import type { ModelCapabilities, ModelCapabilitiesFile } from '../shared/model-capabilities.js';
import type { Logger } from './log.js';
import { reasoningEfforts } from './reasoning.js';
import { RouteError } from './util.js';

const modelId = z.string().regex(/^[^/\s]+\/[^\s]+$/u, 'Use a provider/model ID.');
const tokens = z.number().int().positive();
const capabilities = z
    .strictObject({
        contextWindowTokens: tokens.min(8).optional(),
        maxOutputTokens: tokens.optional(),
        reasoningEfforts: z.array(z.string().regex(/^[a-z][a-z0-9-]*$/u)).optional(),
        inputModalities: z
            .array(z.enum(['text', 'image']))
            .refine((values) => values.includes('text'), 'Include text.')
            .optional(),
    })
    .refine(
        ({ contextWindowTokens, maxOutputTokens }) =>
            contextWindowTokens === undefined || maxOutputTokens === undefined || maxOutputTokens < contextWindowTokens,
        { path: ['maxOutputTokens'], error: 'Must be smaller than contextWindowTokens.' },
    );
const config = z.strictObject({ models: z.record(modelId, capabilities) });
const empty = '{\n    "models": {}\n}\n';

function parse(text: string): Map<string, ModelCapabilities> {
    let value: unknown;

    try {
        value = JSON.parse(text);
    } catch {
        throw new RouteError('models.json contains invalid JSON.', 400);
    }

    const result = config.safeParse(value);

    if (!result.success) {
        const issue = result.error.issues[0];

        throw new RouteError(`models.json: ${issue.path.join('.') || 'root'}: ${issue.message}`, 400);
    }

    const models = new Map(Object.entries(result.data.models));

    for (const [id, model] of models) {
        if (model.reasoningEfforts === undefined) {
            continue;
        }

        const supported = reasoningEfforts(id, model.reasoningEfforts);

        if (supported === undefined) {
            throw new RouteError(`models.json: ${id}: reasoningEfforts is unsupported for this provider.`, 400);
        }

        if (supported.length !== model.reasoningEfforts.length) {
            throw new RouteError(`models.json: ${id}: reasoningEfforts contains unsupported values.`, 400);
        }
    }

    return models;
}

export class ModelCapabilitiesStore {
    #snapshot: ModelCapabilitiesFile | undefined;
    #models = new Map<string, ModelCapabilities>();

    public constructor(
        private readonly file: string,
        private readonly log?: Pick<Logger, 'warn'>,
    ) {}

    #readText(): string {
        try {
            return readFileSync(this.file, 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                return empty;
            }

            throw new RouteError('Could not read models.json.', 500);
        }
    }

    public read(): ModelCapabilitiesFile {
        const text = this.#readText();

        if (this.#snapshot?.text !== text) {
            try {
                this.#models = parse(text);
                this.#snapshot = { text };
            } catch (error) {
                this.#snapshot = { text, error: (error as Error).message };
                this.log?.warn('Ignoring invalid models.json and retaining the last valid overrides');
            }
        }

        return this.#snapshot;
    }

    public current(): ReadonlyMap<string, ModelCapabilities> {
        try {
            this.read();
        } catch {
            // A transient read failure leaves the last accepted overrides active.
        }

        return this.#models;
    }

    public save(text: unknown, expectedText: unknown): ModelCapabilitiesFile {
        if (typeof text !== 'string' || typeof expectedText !== 'string') {
            throw new RouteError('Expected the edited JSON and its original contents.', 400);
        }

        const current = this.#readText();

        if (current !== expectedText && current !== text) {
            throw new RouteError('models.json changed on disk. Reload it before saving.', 409);
        }

        const models = parse(text);

        if (current !== text) {
            const temporary = `${this.file}.${randomUUID()}.tmp`;

            try {
                writeFileSync(temporary, text, { mode: 0o600, flag: 'wx' });
                renameSync(temporary, this.file);
            } finally {
                rmSync(temporary, { force: true });
            }
        }

        this.#models = models;
        this.#snapshot = { text };

        return this.#snapshot;
    }
}
