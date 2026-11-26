export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

let minimumLevel: LogLevel = process.env.HTP_LOG_LEVEL === 'debug' ? 'debug' : 'info';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
    debug(message: string, details?: Record<string, unknown>): void;
    info(message: string, details?: Record<string, unknown>): void;
    warn(message: string, details?: Record<string, unknown>): void;
    error(message: string, details?: Record<string, unknown>): void;
    child(bindings: Record<string, unknown>): Logger;
}

function write(level: LogLevel, scope: string, message: string, details?: Record<string, unknown>): void {
    if (ORDER[level] < ORDER[minimumLevel]) {
        return;
    }
    const line = [`[${new Date().toISOString()}] ${level.toUpperCase().padEnd(5)} ${scope} ${message}`];
    if (details && Object.keys(details).length > 0) {
        line.push(safeStringify(details));
    }
    (level === 'error' || level === 'warn' ? console.error : console.log)(line.join(' '));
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

export function createLogger(scope: string, bindings: Record<string, unknown> = {}): Logger {
    return {
        debug: (message, details) => write('debug', scope, message, { ...bindings, ...details }),
        info: (message, details) => write('info', scope, message, { ...bindings, ...details }),
        warn: (message, details) => write('warn', scope, message, { ...bindings, ...details }),
        error: (message, details) => write('error', scope, message, { ...bindings, ...details }),
        child: (next) => createLogger(scope, { ...bindings, ...next }),
    };
}

export function setLogLevel(level: LogLevel): void {
    minimumLevel = level;
}
