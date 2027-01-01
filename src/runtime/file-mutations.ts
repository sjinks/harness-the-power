import { type BigIntStats, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { FileMutationResult, FileMutationTab } from '../shared/file-mutations.js';
import { deleteEntry, renameEntry } from './files.js';
import { RouteError } from './util.js';

function missing(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException).code;

    return code === 'ENOENT' || code === 'ENOTDIR';
}

function sameIdentity(first: BigIntStats, second: BigIntStats): boolean {
    return first.dev === second.dev && first.ino === second.ino;
}

/** Read the directory's spelling, rather than assuming the host's case-sensitivity. */
function entryName(path: string): string {
    const names = readdirSync(dirname(path));
    const name = basename(path);

    if (names.includes(name)) {
        return name;
    }

    const identity = lstatSync(path, { bigint: true });
    const actual = names.find(
        (candidate) =>
            candidate.normalize('NFC').toLowerCase() === name.normalize('NFC').toLowerCase() &&
            sameIdentity(identity, lstatSync(join(dirname(path), candidate), { bigint: true })),
    );

    if (actual === undefined) {
        throw new RouteError('The selected filesystem entry changed. Refresh the Files view and try again.', 409);
    }

    return actual;
}

function sameEntry(first: string, second: string): boolean {
    return (
        sameIdentity(lstatSync(first, { bigint: true }), lstatSync(second, { bigint: true })) &&
        sameIdentity(statSync(dirname(first), { bigint: true }), statSync(dirname(second), { bigint: true })) &&
        entryName(first) === entryName(second)
    );
}

/** Capture containment before mutation. A link leaf is an entry, not the directory it points at. */
function affectedSuffix(source: string, candidate: string): string | undefined {
    let sourceInfo: BigIntStats;

    try {
        sourceInfo = lstatSync(source, { bigint: true });
    } catch (error) {
        if (missing(error)) {
            return undefined;
        }

        throw error;
    }

    const path = resolve(candidate);
    let current = path;

    while (true) {
        try {
            const matches = sourceInfo.isDirectory()
                ? sameIdentity(sourceInfo, statSync(current, { bigint: true }))
                : sameEntry(source, current);

            if (matches) {
                return relative(current, path);
            }
        } catch (error) {
            // A stale editor is not evidence of a match. Other failures must stop the mutation.
            if (!missing(error)) {
                throw error;
            }
        }

        const parent = dirname(current);

        if (parent === current) {
            return undefined;
        }

        current = parent;
    }
}

function validateTabs(value: unknown): FileMutationTab[] {
    if (value === undefined) {
        return [];
    }

    if (!Array.isArray(value) || value.length > 10000) {
        throw new RouteError('Expected an editor path list with at most 10000 entries.', 400);
    }

    for (const item of value as unknown[]) {
        if (!item || (typeof item !== 'object' && typeof item !== 'function')) {
            throw new RouteError('Expected editor IDs and absolute editor/workspace paths.', 400);
        }

        const tab = item as Partial<FileMutationTab>;

        if (
            typeof tab.id !== 'string' ||
            typeof tab.path !== 'string' ||
            !isAbsolute(tab.path) ||
            (tab.workspacePath !== undefined &&
                (typeof tab.workspacePath !== 'string' || !isAbsolute(tab.workspacePath)))
        ) {
            throw new RouteError('Expected editor IDs and absolute editor/workspace paths.', 400);
        }
    }

    return value as FileMutationTab[];
}

/** Synchronous registry check, identity capture and mutation: no new workspace can register between them. */
export function mutateEntry(
    source: string,
    destination: string | undefined,
    workspacePaths: string[],
    requestedTabs?: unknown,
): FileMutationResult {
    const tabs = validateTabs(requestedTabs);

    for (const workspace of workspacePaths) {
        if (affectedSuffix(source, workspace) !== undefined) {
            throw new RouteError('Close open workspaces inside this entry before renaming or deleting it.', 409);
        }
    }

    const affectedTabs: FileMutationResult['affectedTabs'] = [];

    for (const tab of tabs) {
        const suffix = affectedSuffix(source, tab.path);

        if (suffix === undefined) {
            continue;
        }

        const update: FileMutationResult['affectedTabs'][number] = { id: tab.id, previousPath: tab.path };

        if (destination !== undefined) {
            // Resolve only the parent: the requested leaf does not exist yet, and may change capitalization.
            const lexicalSuffix = relative(resolve(source), resolve(tab.path));
            const lexicalMatch =
                lexicalSuffix === '' ||
                (!lexicalSuffix.startsWith(`..${sep}`) && lexicalSuffix !== '..' && !isAbsolute(lexicalSuffix));
            const destinationRoot = lexicalMatch
                ? destination
                : join(realpathSync(dirname(destination)), basename(destination));

            update.path = join(destinationRoot, suffix);

            if (tab.workspacePath) {
                const parentSuffix = affectedSuffix(tab.workspacePath, dirname(destination));
                const canonicalDestination = join(realpathSync(dirname(destination)), basename(destination), suffix);
                update.relativePath =
                    parentSuffix === undefined
                        ? relative(realpathSync(tab.workspacePath), canonicalDestination)
                        : join(parentSuffix, basename(destination), suffix);
            }
        }

        if (process.platform === 'win32') {
            update.path = update.path?.replaceAll('\\', '/');
            update.relativePath = update.relativePath?.replaceAll('\\', '/');
        }

        affectedTabs.push(update);
    }

    if (destination === undefined) {
        deleteEntry(source);
    } else {
        renameEntry(source, destination);
    }

    return { affectedTabs };
}
