import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { environmentValue, mergeEnvironment } from './env.js';
import type { HookEvent } from '../shared/protocol.js';
import type { HookConfig } from './customizations/hooks.js';
import { expandVariables } from './mcp-config.js';
import { runtimeEvents } from './events.js';

/** Hook output, and the response of an HTTP hook, are cut off here rather than exhausting memory. */
export const HOOK_OUTPUT_LIMIT = 10 * 1024 * 1024;

/** `additionalContext` of postToolUse hooks, joined, is capped here. */
export const TOOL_CONTEXT_LIMIT = 10 * 1024;

/** The environment variable that lets HTTP hooks call this machine over plain http. */
export const ALLOW_LOCALHOST = 'COPILOT_HOOK_ALLOW_LOCALHOST';

/** The events whose HTTP hooks must use https, because their answer can grant tool permissions. */
const HTTPS_ONLY: Partial<Record<HookEvent, true>> = { preToolUse: true, permissionRequest: true };

const VSCODE_EVENT: Record<HookEvent, string> = {
    sessionStart: 'SessionStart',
    sessionEnd: 'SessionEnd',
    userPromptSubmitted: 'UserPromptSubmit',
    userPromptTransformed: 'UserPromptTransformed',
    preToolUse: 'PreToolUse',
    postToolUse: 'PostToolUse',
    postToolUseFailure: 'PostToolUseFailure',
    permissionRequest: 'PermissionRequest',
    agentStop: 'Stop',
    subagentStart: 'SubagentStart',
    subagentStop: 'SubagentStop',
    preCompact: 'PreCompact',
    notification: 'Notification',
    errorOccurred: 'ErrorOccurred',
};

/** The VS Code payload spells these fields differently from their names run through snake_case. */
const VSCODE_FIELDS: Partial<Record<HookEvent, Record<string, string>>> = {
    preToolUse: { toolArgs: 'toolInput' },
    postToolUse: { toolArgs: 'toolInput' },
    postToolUseFailure: { toolArgs: 'toolInput' },
    subagentStop: { response: 'lastAssistantMessage' },
};

export interface HookRun {
    /**
     * How the hook ended. `failed` is a command that exited with a code other than 0 or 2; `unreachable` is an HTTP
     * hook whose request failed or was answered with an error.
     */
    status: 'ok' | 'exit-2' | 'failed' | 'unreachable' | 'timeout' | 'refused' | 'aborted';
    /** The JSON object the hook returned, when it returned one. */
    output?: Record<string, unknown>;
    /** Everything the command wrote to stdout, after progress lines were taken out. */
    stdout?: string;
    /** What the command wrote to stderr. */
    stderr?: string;
    /** What went wrong, in one line, for the log. */
    message?: string;
    /** Set while looking for a shell: the command was not started because this one is not installed. */
    missingShell?: true;
}

export interface HookRunOptions {
    /** Folder hooks run in, and that a relative `cwd` is resolved against: the workspace, or the home folder. */
    root: string;
    /** Kills a hook that is still running when the run it belongs to is stopped. */
    signal?: AbortSignal;
    env?: NodeJS.ProcessEnv;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function snakeCase(name: string): string {
    return name.replace(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`);
}

/** Renames the keys of a payload the way the VS Code format spells them, nested objects included. */
function snakeKeys(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(snakeKeys);
    }

    if (!isRecord(value)) {
        return value;
    }

    const result: Record<string, unknown> = {};

    for (const [key, item] of Object.entries(value)) {
        result[snakeCase(key)] = snakeKeys(item);
    }

    return result;
}

/**
 * The input a hook receives for one event: camelCase fields and a millisecond timestamp, or, for an event written
 * the VS Code way, snake_case fields, an ISO timestamp and a `hook_event_name`.
 */
export function hookInput(
    hook: HookConfig,
    common: { sessionId: string; cwd: string },
    fields: Record<string, unknown>,
): Record<string, unknown> {
    if (!hook.vscodeFormat) {
        // The notification payload names `hook_event_name` in both formats.
        const named = hook.event === 'notification' ? { hook_event_name: VSCODE_EVENT.notification } : {};

        return { sessionId: common.sessionId, timestamp: Date.now(), cwd: common.cwd, ...named, ...fields };
    }

    const renamed: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(fields)) {
        renamed[VSCODE_FIELDS[hook.event]?.[key] ?? key] = value;
    }

    return {
        hook_event_name: VSCODE_EVENT[hook.event],
        session_id: common.sessionId,
        timestamp: new Date().toISOString(),
        cwd: common.cwd,
        ...(snakeKeys(renamed) as Record<string, unknown>),
    };
}

/**
 * The JSON object a hook returned, if any. A line that is a `progress` message is taken out on its way: the rest
 * is joined, trimmed and parsed once, and anything that is not one JSON object counts as no output.
 */
export function parseHookOutput(stdout: string): { output?: Record<string, unknown>; progress: string[] } {
    const kept: string[] = [];
    const progress: string[] = [];

    for (const line of stdout.split('\n')) {
        const trimmed = line.trim();

        if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
            try {
                const value: unknown = JSON.parse(trimmed);

                if (isRecord(value) && value.type === 'progress') {
                    progress.push(typeof value.message === 'string' ? value.message : '');
                    continue;
                }
            } catch {
                // Not a progress message: an ordinary line.
            }
        }

        kept.push(line);
    }

    const text = kept.join('\n').trim();

    if (text.length === 0) {
        return { progress };
    }

    try {
        const value: unknown = JSON.parse(text);

        return { output: isRecord(value) ? value : undefined, progress };
    } catch {
        return { progress };
    }
}

/** A string field of a hook output. Anything but a string counts as absent, as does an empty or blank string. */
export function textOf(output: Record<string, unknown> | undefined, field: string): string | undefined {
    const value = output?.[field];

    return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

/** The directory a hook runs in: its own `cwd`, relative to the root, or the root. */
export function hookWorkingDirectory(hook: HookConfig, root: string, env: NodeJS.ProcessEnv): string {
    return hook.cwd ? resolve(root, expandVariables(hook.cwd, env)) : root;
}

/** The command line of a command hook, for messages: the script, or the executable with its arguments. */
export function hookCommandLine(hook: HookConfig): string {
    if (hook.kind !== 'command') {
        return hook.kind === 'http' ? hook.url : 'prompt';
    }

    return hook.field === 'exec' ? [hook.program, ...(hook.args ?? [])].join(' ') : hook.program;
}

/**
 * The address of an HTTP hook, or the reason it is refused. Only https is allowed by default; plain http reaches
 * this machine alone, and only when `COPILOT_HOOK_ALLOW_LOCALHOST=1` asks for it. Hooks that can grant tool
 * permissions, and hooks that send environment variables, always need https.
 */
export function httpHookAddress(
    hook: Extract<HookConfig, { kind: 'http' }>,
    env: NodeJS.ProcessEnv,
): { url: string } | { reason: string } {
    let url: URL;

    try {
        url = new URL(expandVariables(hook.url, env));
    } catch {
        return { reason: `"${hook.url}" is not a valid address` };
    }

    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return { reason: `"${hook.url}" is not an http or https address` };
    }

    if (url.protocol === 'https:') {
        return { url: url.toString() };
    }

    const loopback =
        url.hostname === 'localhost' || url.hostname === '[::1]' || /^127(\.\d{1,3}){3}$/u.test(url.hostname);

    if (HTTPS_ONLY[hook.event]) {
        return { reason: `${hook.event} hooks must use https, because their answer can grant permissions` };
    }

    if ((hook.allowedEnvVars?.length ?? 0) > 0) {
        return { reason: 'hooks that send environment variables must use https' };
    }

    if (!loopback) {
        return { reason: 'only https addresses are allowed' };
    }

    if (environmentValue(env, ALLOW_LOCALHOST) !== '1') {
        return { reason: `plain http on this machine needs ${ALLOW_LOCALHOST}=1` };
    }

    return { url: url.toString() };
}

/** Header values with the environment variables the hook allows expanded; every other `${...}` stays as written. */
export function httpHookHeaders(
    hook: Extract<HookConfig, { kind: 'http' }>,
    env: NodeJS.ProcessEnv,
): Record<string, string> {
    const headers: Record<string, string> = {};

    for (const [name, value] of Object.entries(hook.headers ?? {})) {
        headers[name] = value.replace(/\$\{(\w+)\}/gu, (match, variable: string) =>
            hook.allowedEnvVars?.includes(variable) ? (environmentValue(env, variable) ?? '') : match,
        );
    }

    return headers;
}

/** Reads a response body up to the hook output limit. */
async function boundedBody(response: Response): Promise<string> {
    const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = response.body?.getReader();

    if (!reader) {
        return '';
    }

    const chunks: Uint8Array[] = [];
    let size = 0;

    for (;;) {
        const { done, value } = await reader.read();

        if (done) {
            break;
        }

        const room = HOOK_OUTPUT_LIMIT - size;

        if (room <= 0) {
            await reader.cancel();
            break;
        }

        chunks.push(value.subarray(0, room));
        size += Math.min(room, value.byteLength);
    }

    const joined = new Uint8Array(size);
    let offset = 0;

    for (const chunk of chunks) {
        joined.set(chunk, offset);
        offset += chunk.byteLength;
    }

    return new TextDecoder().decode(joined);
}

async function runHttpHook(
    hook: Extract<HookConfig, { kind: 'http' }>,
    input: Record<string, unknown>,
    options: HookRunOptions,
): Promise<HookRun> {
    const env = options.env ?? process.env;
    const address = httpHookAddress(hook, env);

    if ('reason' in address) {
        return { status: 'refused', message: address.reason };
    }

    const timeout = AbortSignal.timeout(hook.timeoutMs);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    let response: Response;

    try {
        response = await fetch(address.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...httpHookHeaders(hook, env) },
            body: JSON.stringify(input),
            redirect: 'error',
            signal,
        });
    } catch (error) {
        if (options.signal?.aborted) {
            return { status: 'aborted' };
        }

        const status = timeout.aborted ? 'timeout' : 'unreachable';
        const url = address.url;
        let detail: string;

        if (timeout.aborted) {
            detail = `timed out after ${Math.round(hook.timeoutMs / 1000)} seconds`;
        } else {
            detail = `could not be reached: ${error instanceof Error ? error.message : String(error)}`;
        }

        return { status, message: `HTTP hook ${url} ${detail}` };
    }

    if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);

        return { status: 'unreachable', message: `HTTP hook ${address.url} answered ${response.status}` };
    }

    const text = await boundedBody(response);
    const { output } = parseHookOutput(text);

    return { status: 'ok', output };
}

/** A command hook that is started through a shell. */
interface SpawnedHook {
    shell: string;
    args: string[];
}

/** How a command hook is started: its executable as is, or a shell that runs its command. */
function hookLaunchers(hook: Extract<HookConfig, { kind: 'command' }>): SpawnedHook[] {
    if (hook.field === 'exec') {
        return [{ shell: hook.program, args: hook.args ?? [] }];
    }

    if (process.platform === 'win32' && hook.field !== 'bash') {
        return [{ shell: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', hook.program] }];
    }

    // Bash is the shell of command hooks; a machine without it gets the POSIX shell.
    return [
        { shell: 'bash', args: ['-c', hook.program] },
        { shell: 'sh', args: ['-c', hook.program] },
    ];
}

/** Starts one command hook and collects what it writes until it exits, is killed, or cannot be started. */
function spawnHook(
    launch: SpawnedHook,
    hook: Extract<HookConfig, { kind: 'command' }>,
    input: Record<string, unknown>,
    options: HookRunOptions & { cwd: string; env: NodeJS.ProcessEnv; onProgress: (message: string) => void },
): Promise<HookRun> {
    const description = hookCommandLine(hook);
    const shown = description.length > 80 ? `${description.slice(0, 80)}…` : description;

    return new Promise((resolve) => {
        let timedOut = false;
        let stdout = '';
        let stderr = '';
        let settled = false;
        const child = spawn(launch.shell, launch.args, {
            cwd: options.cwd,
            env: options.env,
            stdio: ['pipe', 'pipe', 'pipe'],
            detached: process.platform !== 'win32',
        });
        const kill = (): void => {
            if (!child.pid) {
                return;
            }

            try {
                if (process.platform === 'win32') {
                    child.kill();
                } else {
                    // The command runs in a process group of its own, so what it spawned ends with it.
                    process.kill(-child.pid, 'SIGKILL');
                }
            } catch {
                child.kill('SIGKILL');
            }
        };
        const timer = setTimeout(() => {
            timedOut = true;
            kill();
        }, hook.timeoutMs);
        const finish = (run: HookRun): void => {
            if (settled) {
                return;
            }

            settled = true;
            clearTimeout(timer);
            options.signal?.removeEventListener('abort', kill);
            resolve(run);
        };

        child.once('error', (error) => {
            finish(
                error.name === 'ENOENT'
                    ? { status: 'failed', message: `Could not start hook: ${error.message}`, missingShell: true }
                    : { status: 'failed', message: `Could not start hook: ${error.message}` },
            );
        });
        options.signal?.addEventListener('abort', kill, { once: true });
        child.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.subarray(0, Math.max(0, HOOK_OUTPUT_LIMIT - Buffer.byteLength(stdout))).toString('utf8');
        });
        child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.subarray(0, Math.max(0, HOOK_OUTPUT_LIMIT - Buffer.byteLength(stderr))).toString('utf8');
        });
        // A hook that never reads its input closes stdin first; that is not an error.
        child.stdin.on('error', () => undefined);
        child.stdin.end(`${JSON.stringify(input)}\n`);
        child.once('close', (code, signal) => {
            if (settled) {
                return;
            }

            const { output, progress } = parseHookOutput(stdout);
            const seconds = Math.round(hook.timeoutMs / 1000);

            for (const message of progress) {
                options.onProgress(message);
            }

            if (timedOut) {
                finish({
                    status: 'timeout',
                    message: `Hook command timed out after ${seconds} seconds: ${shown}`,
                    stderr: stderr.trim(),
                });
            } else if (code === 0) {
                finish({ status: 'ok', output, stderr: stderr.trim() });
            } else if (code === 2) {
                finish({ status: 'exit-2', output, stdout: stdout.trim(), stderr: stderr.trim() });
            } else {
                finish({
                    status: options.signal?.aborted ? 'aborted' : 'failed',
                    message: `Hook command exited with code ${code ?? signal}: ${shown}`,
                    stderr: stderr.trim(),
                });
            }
        });

        if (options.signal?.aborted) {
            kill();
        }
    });
}

async function runCommandHook(
    hook: Extract<HookConfig, { kind: 'command' }>,
    input: Record<string, unknown>,
    options: HookRunOptions,
    onProgress: (message: string) => void,
): Promise<HookRun> {
    const env = options.env ?? process.env;
    const overrides = Object.fromEntries(
        Object.entries(hook.env ?? {}).map(([name, value]) => [name, expandVariables(value, env)]),
    );
    const childEnv = mergeEnvironment([env, overrides]);

    let last: HookRun = { status: 'failed', message: 'Could not start hook' };

    for (const launch of hookLaunchers(hook)) {
        last = await spawnHook(launch, hook, input, {
            ...options,
            cwd: hookWorkingDirectory(hook, options.root, env),
            env: childEnv,
            onProgress,
        });

        if (!('missingShell' in last)) {
            return last;
        }

        last = { status: 'failed', message: last.message };
    }

    return last;
}

/** Runs one hook with the input of an event and reads what it answered. */
export async function runHook(
    hook: HookConfig,
    input: Record<string, unknown>,
    options: HookRunOptions,
): Promise<HookRun> {
    if (hook.kind === 'http') {
        return runHttpHook(hook, input, options);
    }

    if (hook.kind === 'prompt') {
        // A prompt hook has nothing to run: its text is submitted as if the user typed it.
        return { status: 'ok' };
    }

    return runCommandHook(hook, input, options, (message) =>
        runtimeEvents.emit({ type: 'log', level: 'info', message: `Hook: ${message}` }),
    );
}
