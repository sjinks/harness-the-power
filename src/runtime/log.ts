export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

type LogSink = (line: string) => void;

let minimumLevel: LogLevel = process.env.HTP_LOG_LEVEL === 'debug' ? 'debug' : 'info';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
    debug(message: string, details?: Record<string, unknown>): void;
    info(message: string, details?: Record<string, unknown>): void;
    warn(message: string, details?: Record<string, unknown>): void;
    error(message: string, details?: Record<string, unknown>): void;
    child(bindings: Record<string, unknown>): Logger;
}

function safeStringify(value: unknown): string {
    const seen = new WeakSet<object>();

    try {
        return JSON.stringify(value, (_key, item: unknown) => {
            if (typeof item !== 'object' || item === null) {
                return item instanceof Error ? { name: item.name, message: item.message } : item;
            }

            if (seen.has(item)) {
                return '[Circular]';
            }

            seen.add(item);

            return item;
        });
    } catch {
        return '[Unserializable]';
    }
}

function write(level: LogLevel, scope: string, message: string, details: Record<string, unknown>, sink: LogSink): void {
    if (ORDER[level] < ORDER[minimumLevel]) {
        return;
    }

    const line = [`[${new Date().toISOString()}] ${level.toUpperCase().padEnd(5)} ${scope} ${message}`];

    if (Object.keys(details).length > 0) {
        line.push(safeStringify(details));
    }

    sink(`${line.join(' ')}\n`);
}

export function createLogger(
    scope: string,
    bindings: Record<string, unknown> = {},
    sink: LogSink = (line) => {
        process.stdout.write(line);
    },
): Logger {
    return {
        debug: (message, details) => write('debug', scope, message, { ...bindings, ...details }, sink),
        info: (message, details) => write('info', scope, message, { ...bindings, ...details }, sink),
        warn: (message, details) => write('warn', scope, message, { ...bindings, ...details }, sink),
        error: (message, details) => write('error', scope, message, { ...bindings, ...details }, sink),
        child: (next) => createLogger(scope, { ...bindings, ...next }, sink),
    };
}

export function setLogLevel(level: LogLevel): void {
    minimumLevel = level;
}
