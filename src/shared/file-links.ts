const FILE_LINK_FRAGMENT = '#htp-file=';

export function fileLinkHref(location: string): string {
    return `${FILE_LINK_FRAGMENT}${encodeURIComponent(location.replace(/[\uD800-\uDFFF]/gu, '\uFFFD'))}`;
}

/** Recovers the original link location from a fragment used by the transcript. */
export function fileLinkLocation(fragment: string): string | undefined {
    if (fragment.startsWith(FILE_LINK_FRAGMENT)) {
        try {
            return decodeURIComponent(fragment.slice(FILE_LINK_FRAGMENT.length));
        } catch {
            return undefined;
        }
    }

    return undefined;
}

export interface FilePosition {
    line: number;
    column?: number;
}

/** Accepts Markdown file targets such as readme.txt:35 and src/main.ts#L12. */
export function parseFileLink(location: string): { path: string; position?: FilePosition } | undefined {
    let target = location;

    if (/^file:/iu.test(target)) {
        const url = URL.parse(target);

        if (!url || url.hostname) {
            return undefined;
        }

        target = url.pathname.replace(/^\/(?=[a-zA-Z]:\/)/u, '') + url.hash;
    }

    const fragment = /#L(\d+)(?:C(\d+))?(?:-L\d+(?:C\d+)?)?$/iu.exec(target);
    const suffix = /:(\d+)(?::(\d+))?$/u.exec(target);
    const position = fragment ?? suffix;
    const encodedPath = position ? target.slice(0, position.index) : target;
    let path: string;

    try {
        path = decodeURIComponent(encodedPath).replaceAll('\\', '/');
    } catch {
        return undefined;
    }

    const windowsAbsolute = /^[a-zA-Z]:\//u.test(path);

    if (
        !path ||
        /[\r\n#?]/u.test(path) ||
        path.includes('\0') ||
        path.startsWith('//') ||
        (!windowsAbsolute && path.includes(':')) ||
        (position === suffix && suffix && !/[./]/u.test(path))
    ) {
        return undefined;
    }

    if (!position) {
        return { path };
    }

    const line = Number(position[1]);
    const columnText = position.at(2);
    const column = columnText === undefined ? undefined : Number(columnText);

    if (
        !Number.isSafeInteger(line) ||
        line < 1 ||
        (column !== undefined && (!Number.isSafeInteger(column) || column < 1))
    ) {
        return undefined;
    }

    return { path, position: { line, column } };
}

export function resolveFileLinkPath(path: string, workspace?: string): string | undefined {
    if (path.startsWith('/') || /^[a-zA-Z]:\//u.test(path)) {
        return path;
    }

    if (!workspace) {
        return undefined;
    }

    const relative: string[] = [];

    for (const segment of path.split('/')) {
        if (!segment || segment === '.') {
            continue;
        }

        if (segment === '..') {
            if (relative.pop() === undefined) {
                return undefined;
            }
        } else {
            relative.push(segment);
        }
    }

    return relative.length ? `${workspace.replaceAll('\\', '/').replace(/\/$/u, '')}/${relative.join('/')}` : undefined;
}
