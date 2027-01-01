import {
    closeSync,
    existsSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { dump, load } from 'js-yaml';
import { z } from 'zod';
import { type ModelRouterDocument, modelRouterDocumentSchema } from '../shared/model-router-schema.js';
import { discoverModelRouters, modelRouterId } from './customizations/model-routers.js';
import type { RuntimePaths } from './paths.js';
import { RouteError } from './util.js';

const requestSchema = z.strictObject({
    name: z
        .string()
        .regex(/^[a-z0-9][a-z0-9_-]*$/u, 'Use lowercase letters, digits, underscores or hyphens')
        .optional(),
    path: z.string().optional(),
    document: modelRouterDocumentSchema,
    expected: modelRouterDocumentSchema.optional(),
});

function canonical(document: ModelRouterDocument): string {
    return JSON.stringify({
        ...document,
        routes: document.routes.map((route) => ({
            ...route,
            model: typeof route.model === 'string' ? [route.model] : route.model,
        })),
    });
}

/** Trust the configured home itself, but never follow redirected destination directories beneath it. */
function validatePersonalDirectory(directory: string, home: string): void {
    const trustedHome = resolve(home);

    for (let current = directory; current !== trustedHome; current = dirname(current)) {
        const status = lstatSync(current, { throwIfNoEntry: false });

        if (status && !status.isDirectory()) {
            throw new RouteError(
                'Personal model-router directories must be real directories, not symbolic links.',
                403,
            );
        }

        if (current === dirname(current)) {
            break;
        }
    }
}

/** Save only personal router definitions, never a workspace-selected destination. */
export function saveModelRouter(paths: Pick<RuntimePaths, 'home' | 'copilotHome'>, input: unknown): string {
    const parsed = requestSchema.safeParse(input);

    if (!parsed.success) {
        throw new RouteError(
            parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('\n'),
            400,
        );
    }

    const { name, path, document, expected } = parsed.data;

    if (Boolean(name) === Boolean(path)) {
        throw new RouteError('Provide a new filename or an existing router path, not both.', 400);
    }

    const roots = [resolve(paths.home, '.agents/model-routers'), resolve(paths.copilotHome, 'model-routers')];
    const file = path ?? join(roots[0], `${name}.model-router.yaml`);

    if (
        !roots.includes(dirname(file)) ||
        basename(file) === '.model-router.yaml' ||
        !file.endsWith('.model-router.yaml')
    ) {
        throw new RouteError('Router files must be directly inside a supported personal model-routers directory.', 403);
    }

    validatePersonalDirectory(dirname(file), paths.home);

    if (path) {
        if (!existsSync(file) || !lstatSync(file).isFile()) {
            throw new RouteError('The router file is missing or is not a regular file. Reload before editing.', 409);
        }

        let current: ModelRouterDocument;

        try {
            current = modelRouterDocumentSchema.parse(load(readFileSync(file, 'utf8')));
        } catch {
            throw new RouteError('The router file is no longer valid. Repair it in the file editor and reload.', 409);
        }

        if (!expected || canonical(current) !== canonical(expected)) {
            throw new RouteError('The router changed since it was opened. Reload before saving.', 409);
        }
    } else {
        const id = modelRouterId(basename(file));

        if (discoverModelRouters(paths).files.some((candidate) => modelRouterId(basename(candidate)) === id)) {
            throw new RouteError('A personal router with this filename already exists. Choose another name.', 409);
        }
    }

    mkdirSync(dirname(file), { recursive: true });
    validatePersonalDirectory(dirname(file), paths.home);
    const content = dump(document, { noRefs: true, lineWidth: 100 });

    if (!path) {
        // Cleanup belongs only to this exclusive open; an open failure must never remove another writer's file.
        const descriptor = openSync(file, 'wx', 0o600);

        try {
            try {
                writeFileSync(descriptor, content);
            } finally {
                closeSync(descriptor);
            }
        } catch (error) {
            rmSync(file, { force: true });

            throw error;
        }
    } else {
        const temporary = `${file}.${randomUUID()}.tmp`;

        try {
            writeFileSync(temporary, content, { flag: 'wx', mode: lstatSync(file).mode & 0o777 });
            renameSync(temporary, file);
        } finally {
            rmSync(temporary, { force: true });
        }
    }

    return file;
}
