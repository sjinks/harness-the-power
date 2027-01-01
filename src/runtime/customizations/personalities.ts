import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { PersonalityInfo } from '../../shared/system-prompt.js';
import { asString, parseFrontmatter } from './frontmatter.js';

export interface LoadedPersonality {
    info: PersonalityInfo;
    content: string;
}

function readPersonality(
    path: string,
    filename: string,
    relativePath: string,
    scope: PersonalityInfo['scope'],
): LoadedPersonality | undefined {
    try {
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

        try {
            if (!fstatSync(fd).isFile()) {
                return undefined;
            }

            const { data, content, error } = parseFrontmatter(readFileSync(fd, 'utf8'));
            const description = asString(data.description);

            if (error || !content || !description) {
                return undefined;
            }

            const name = asString(data.name) ?? filename.replace(/\.personality\.md$/iu, '');
            const id = createHash('sha256').update(path).digest('hex');

            return { info: { id, name, description, path, relativePath, scope }, content };
        } finally {
            closeSync(fd);
        }
    } catch {
        return undefined;
    }
}

export function discoverPersonalities(workspaceRoot?: string, dataDir?: string): LoadedPersonality[] {
    const roots = [
        { root: workspaceRoot, directories: ['.htp', 'personalities'], scope: 'workspace' },
        { root: dataDir, directories: ['personalities'], scope: 'user' },
    ] as const;
    const personalities: LoadedPersonality[] = [];

    rootLoop: for (const { root, directories, scope } of roots) {
        if (!root) {
            continue;
        }

        try {
            let directory = root;

            for (const part of directories) {
                directory = join(directory, part);

                if (!lstatSync(directory).isDirectory()) {
                    continue rootLoop;
                }
            }

            for (const entry of readdirSync(directory, { withFileTypes: true })) {
                if (!entry.isFile() || !/\.personality\.md$/iu.test(entry.name)) {
                    continue;
                }

                const path = join(directory, entry.name);
                const relativePath = [...directories, entry.name].join('/');
                const personality = readPersonality(path, entry.name, relativePath, scope);

                if (personality) {
                    personalities.push(personality);
                }
            }
        } catch {
            // Missing or unreadable customization directories contribute no personalities.
        }
    }

    return personalities.sort((a, b) => a.info.name.localeCompare(b.info.name) || a.info.id.localeCompare(b.info.id));
}
