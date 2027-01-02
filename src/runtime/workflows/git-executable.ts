import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join, relative, sep } from 'node:path';

export function isInside(root: string, candidate: string): boolean {
    const path = relative(root, candidate);

    return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

/** On Windows, a root-relative path such as \tools is not a fully qualified
 * executable location, and UNC/device paths can refer to network resources. */
function absoluteHostPath(path: string): boolean {
    return process.platform === 'win32' ? /^[a-z]:[\\/]/iu.test(path) : isAbsolute(path);
}

/** PATH is a host setting, not a workspace setting. Ignore all current-dir,
 * relative, and workspace entries, including symlinks into the workspace. */
export async function resolveGitExecutable(
    root: string,
    hostPath = process.env.PATH ?? process.env.Path ?? '',
): Promise<string | undefined> {
    const name = process.platform === 'win32' ? 'git.exe' : 'git';

    for (const directory of hostPath.split(delimiter)) {
        // Windows PATH sometimes quotes individual absolute entries.
        const entry = directory.replace(/^"(.*)"$/u, '$1');

        if (!absoluteHostPath(entry) || isInside(root, entry)) {
            continue;
        }

        try {
            const canonicalDir = await realpath(entry);

            if (!absoluteHostPath(canonicalDir) || isInside(root, canonicalDir)) {
                continue;
            }

            const executable = await realpath(join(canonicalDir, name));

            if (absoluteHostPath(executable) && !isInside(root, executable) && (await stat(executable)).isFile()) {
                await access(executable, constants.X_OK);

                return executable;
            }
        } catch {
            // Absent or inaccessible candidates are not trusted executables.
        }
    }

    return undefined;
}
