export function relativeTime(
    iso: string,
    now: number = Date.now(),
    style: Intl.RelativeTimeFormatOptions['style'] = 'long',
): string {
    const then = new Date(iso).getTime();
    const seconds = Math.round((now - then) / 1000);

    if (!Number.isFinite(then)) {
        return '';
    }

    const formatter = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style });

    if (Math.abs(seconds) < 45) {
        return formatter.format(-seconds, 'second');
    }

    const minutes = Math.round(seconds / 60);

    if (Math.abs(minutes) < 55) {
        return formatter.format(-minutes, 'minute');
    }

    const hours = Math.round(minutes / 60);

    if (Math.abs(hours) < 22) {
        return formatter.format(-hours, 'hour');
    }

    const days = Math.round(hours / 24);

    if (Math.abs(days) < 26) {
        return formatter.format(-days, 'day');
    }

    const months = Math.round(days / 30);

    if (Math.abs(months) < 11) {
        return formatter.format(-months, 'month');
    }

    return formatter.format(-Math.round(days / 365), 'year');
}

export function formatBytes(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`;
    }

    const units = ['KB', 'MB', 'GB'];
    let value = bytes / 1024;
    let unit = 0;

    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
    }

    return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

export function formatTokens(count: number): string {
    if (count >= 1_000_000) {
        return `${(count / 1_000_000).toFixed(1)}M`;
    }

    if (count >= 1_000) {
        return `${(count / 1_000).toFixed(count >= 100_000 ? 0 : 1)}K`;
    }

    return String(count);
}

/** `zhipuai/glm-5.4` → `glm-5.4`, `llmgateway-providers/fireworks/glm-5.3` → `glm-5.3`. */
export function shortModelName(modelId: string | undefined): string {
    if (!modelId) {
        return 'Default';
    }

    return modelId.slice(modelId.lastIndexOf('/') + 1);
}

export function providerOf(modelId: string | undefined): string {
    if (!modelId) {
        return '';
    }

    const parts = modelId.split('/');
    parts.pop();

    return parts.join('/') || modelId;
}

export function baseName(path: string): string {
    return path.slice(path.lastIndexOf('/') + 1);
}

export function truncate(text: string, length: number): string {
    const single = text.replace(/\s+/gu, ' ');

    return single.length > length ? `${single.slice(0, length - 1)}…` : single;
}

export function initials(name: string): string {
    const words = name.trim().split(/\s+/u).filter(Boolean);

    return (words.length > 1 ? `${words[0][0]}${words[1][0]}` : name.slice(0, 2)).toUpperCase();
}

export function homeRelative(path: string, home: string | undefined): string {
    return home && path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;
}

export function errorMessage(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }

    if (typeof error === 'object' && error !== null && 'message' in error) {
        return String(error.message);
    }

    return String(error);
}

/** `undefined` for a value that is missing or empty, so that a default can take its place with `??`. */
export function nonEmpty(value: string | null | undefined): string | undefined {
    return value === null || value === undefined || value === '' ? undefined : value;
}
