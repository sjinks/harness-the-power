import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { CustomizationToggle, HookEvent, HookInfo, HookIssue, HookSource } from '../../shared/protocol.js';
import { TOOL } from '../tools.js';
import { parseJsonc } from '../util.js';
import { customizationToggle } from './preferences.js';

/** Every event by the lower-cased spelling of its runtime name and of the aliases that select it. */
const EVENT_NAMES: Partial<Record<string, HookEvent>> = {
    sessionstart: 'sessionStart',
    sessionend: 'sessionEnd',
    userpromptsubmit: 'userPromptSubmitted',
    userpromptsubmitted: 'userPromptSubmitted',
    userprompttransformed: 'userPromptTransformed',
    pretooluse: 'preToolUse',
    posttooluse: 'postToolUse',
    posttoolusefailure: 'postToolUseFailure',
    permissionrequest: 'permissionRequest',
    agentstop: 'agentStop',
    stop: 'agentStop',
    subagentstart: 'subagentStart',
    subagentstop: 'subagentStop',
    precompact: 'preCompact',
    notification: 'notification',
    erroroccurred: 'errorOccurred',
};

/** The spellings that select the VS Code payload: snake_case fields, an ISO timestamp and a `hook_event_name`. */
const VSCODE_SPELLINGS = new Set([
    'SessionStart',
    'SessionEnd',
    'UserPromptSubmit',
    'PreToolUse',
    'PostToolUse',
    'PostToolUseFailure',
    'PermissionRequest',
    'Stop',
    'SubagentStop',
    'PreCompact',
    'Notification',
    'ErrorOccurred',
]);

/** The events a hook can be written for, in the order the Customizations view lists them. */
export const HOOK_EVENTS: HookEvent[] = [
    'sessionStart',
    'sessionEnd',
    'userPromptSubmitted',
    'userPromptTransformed',
    'preToolUse',
    'postToolUse',
    'postToolUseFailure',
    'permissionRequest',
    'agentStop',
    'subagentStart',
    'subagentStop',
    'preCompact',
    'notification',
    'errorOccurred',
];

/** Events whose entries may carry a `matcher`. */
const MATCHER_EVENTS = new Set<HookEvent>([
    'preToolUse',
    'postToolUse',
    'permissionRequest',
    'preCompact',
    'subagentStart',
    'notification',
]);

/**
 * The command fields of each platform, most specific first. `command` is the fallback for all of them; a hook that
 * names only another platform's field does not run here.
 */
const PLATFORM_FIELDS: Record<string, string[]> = {
    win32: ['powershell', 'windows', 'command'],
    darwin: ['osx', 'bash', 'command'],
    linux: ['linux', 'bash', 'command'],
};

const COMMAND_FIELDS = ['command', 'bash', 'powershell', 'windows', 'osx', 'linux'] as const;

/** Where administrators keep policy hooks on Linux and macOS. Windows keeps them in the folder below. */
export const POLICY_DIR = '/etc/github-copilot/policy.d';

/** The policy folder of this machine. The Windows registry, the other policy source, is not read. */
export function policyHookDir(programData: string | undefined = process.env.ProgramData): string {
    return process.platform === 'win32'
        ? join(programData ?? 'C:\\ProgramData', 'GitHub', 'Copilot', 'policy.d')
        : POLICY_DIR;
}

export const HOOKS_WAITING_FOR_TRUST = 'Waiting for you to trust this workspace before running its hooks';

export const DEFAULT_HOOK_TIMEOUT_MS = 30_000;

/** A custom agent whose front matter declares hooks. */
export interface HookAgent {
    id: string;
    name: string;
    scope: 'user' | 'workspace';
    /** The agent's file. */
    sourceFile: string;
}

export interface HookConfigBase extends CustomizationToggle {
    /** Keeps a hook's preference attached to its definition when other hooks are inserted or reordered. */
    entryId?: string;
    event: HookEvent;
    /** True when the event was written the VS Code way, which selects that payload. */
    vscodeFormat: boolean;
    /** `^(?:matcher)$`. A hook with one fires only for a value that fits it entirely. */
    matcher?: RegExp;
    /** The matcher as written. */
    matcherText?: string;
    timeoutMs: number;
    /** As written: relative to the repository root, or absolute. */
    cwd?: string;
    /** As written. Variables are expanded when the hook runs. */
    env?: Record<string, string>;
    source: HookSource;
    sourceFile: string;
    /** Of an agent's own hook: the agent, whose hooks run only while that agent is selected. */
    agent?: HookAgent;
}

export interface CommandHookConfig extends HookConfigBase {
    kind: 'command';
    /** The shell command, or the executable when `exec` names it. */
    program: string;
    /** The arguments of `exec`, which reach the executable without a shell. */
    args?: string[];
    /** The field the command was read from. */
    field: (typeof COMMAND_FIELDS)[number] | 'exec';
}

export interface HttpHookConfig extends HookConfigBase {
    kind: 'http';
    url: string;
    headers?: Record<string, string>;
    /** Environment variables that may be expanded inside header values. */
    allowedEnvVars?: string[];
}

export interface PromptHookConfig extends HookConfigBase {
    kind: 'prompt';
    prompt: string;
}

export type HookConfig = CommandHookConfig | HttpHookConfig | PromptHookConfig;

/** A hook that a `disableAllHooks` setting keeps from running. `by` is the file that sets it. */
export interface DisabledHook {
    hook: HookConfig;
    by: string;
}

/** What the hook files and blocks of a workspace contribute, with what was wrong with them. */
export interface HookSet {
    /** Policy hooks and the user's own hooks, which run whatever folder is open. */
    always: HookConfig[];
    /** The hooks of the open folder, which run once it is trusted. */
    workspace: HookConfig[];
    /** Hooks that were read and are listed, but do not run. */
    disabled: DisabledHook[];
    /** True when a settings file sets `disableAllHooks`, which covers every hook but the policy ones. */
    allDisabled: boolean;
    errors: HookIssue[];
    dropped: HookIssue[];
    /** Every file that was read. */
    files: string[];
    /** Folders whose hooks are read, so that a hook added there counts as a change. */
    dirs: string[];
}

export const emptyHookSet = (): HookSet => ({
    always: [],
    workspace: [],
    disabled: [],
    allDisabled: false,
    errors: [],
    dropped: [],
    files: [],
    dirs: [],
});

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringsOf(value: unknown): Record<string, string> | undefined {
    if (!isRecord(value)) {
        return undefined;
    }

    const record: Record<string, string> = {};

    for (const [key, item] of Object.entries(value)) {
        if (typeof item !== 'string') {
            return undefined;
        }

        record[key] = item;
    }

    return record;
}

function stringList(value: unknown): string[] | undefined {
    return Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : undefined;
}

/** `timeoutSec`, else `timeout`, in milliseconds. `-1` when one is written but is not a positive number. */
function timeoutOf(raw: Record<string, unknown>): number {
    const value = raw.timeoutSec !== undefined ? raw.timeoutSec : raw.timeout;

    if (value === undefined) {
        return DEFAULT_HOOK_TIMEOUT_MS;
    }

    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value * 1000) : -1;
}

/** The event a key of the `hooks` map names, and whether it was spelled the VS Code way. */
export function hookEventOf(key: string): { event: HookEvent; vscodeFormat: boolean } | undefined {
    const event = EVENT_NAMES[key.toLowerCase()];

    return event ? { event, vscodeFormat: VSCODE_SPELLINGS.has(key) } : undefined;
}

/**
 * The shell command of an entry: the field of this platform, else `command`. A hook written for another platform
 * only, such as a lone `powershell` on Linux, has none here.
 */
function commandFieldOf(
    raw: Record<string, unknown>,
): { field: CommandHookConfig['field']; program: string } | undefined {
    for (const field of PLATFORM_FIELDS[process.platform] ?? PLATFORM_FIELDS.linux) {
        if (raw[field] !== undefined) {
            const value = raw[field];

            return typeof value === 'string' && value.trim().length > 0
                ? { field: field as CommandHookConfig['field'], program: value.trim() }
                : undefined;
        }
    }

    return undefined;
}

/** Tool names as Copilot spells them, mapped from the names this harness exposes. */
const COPILOT_TOOL: Record<string, string> = {
    [TOOL.view]: 'view',
    [TOOL.writeFile]: 'create',
    [TOOL.editFile]: 'edit',
    [TOOL.astEdit]: 'edit',
    [TOOL.applyPatch]: 'edit',
    [TOOL.deletePath]: 'edit',
    [TOOL.mkdir]: 'edit',
    [TOOL.executeCommand]: 'bash',
    [TOOL.getProcessOutput]: 'bash',
    [TOOL.killProcess]: 'bash',
    [TOOL.searchContent]: 'grep',
    [TOOL.findFiles]: 'glob',
    [TOOL.askUser]: 'ask_user',
    [TOOL.subagent]: 'task',
    [TOOL.taskWrite]: 'update_todo',
    [TOOL.taskUpdate]: 'update_todo',
    [TOOL.taskComplete]: 'update_todo',
    [TOOL.taskCheck]: 'update_todo',
};

/** Claude Code's names for the same tools, for hooks written in its format. */
const CLAUDE_TOOL: Record<string, string> = {
    bash: 'Bash',
    powershell: 'Bash',
    view: 'Read',
    create: 'Write',
    edit: 'Edit',
    grep: 'Grep',
    glob: 'Glob',
    web_fetch: 'WebFetch',
    web_search: 'WebSearch',
    ask_user: 'AskUserQuestion',
    update_todo: 'TodoWrite',
    task: 'Agent',
};

/** The Copilot name of a tool. Tools it has no name for keep the name this harness exposes. */
export function copilotToolName(toolName: string): string {
    if (toolName === TOOL.executeCommand && process.platform === 'win32') {
        return 'powershell';
    }

    return COPILOT_TOOL[toolName] ?? toolName;
}

/** Claude Code's name of a tool, for the matchers and payloads of its format. */
export function claudeToolName(toolName: string): string {
    const copilot = copilotToolName(toolName);

    return CLAUDE_TOOL[copilot] ?? copilot;
}

/** A list of tool names, or of the wildcards that stand for all of them: `Bash`, `Edit|Write`, `*`. */
const LIST_OF_NAMES = /^\*{1,2}$|^[\w.-]+(\|\*{1,2}|\|[\w.-]+)*$/u;

/**
 * Claude's matcher rules for a hook written in its format: `*`, `**` or nothing stands for every tool; a list of
 * names fires for the tools it names; anything else is a regular expression that has to fit Claude's name of the
 * tool, and one that is no regular expression fires for nothing.
 */
function claudeMatcher(pattern: string, toolName: string): boolean {
    const trimmed = pattern.trim();

    if (trimmed === '' || trimmed === '*' || trimmed === '**') {
        return true;
    }

    if (!LIST_OF_NAMES.test(trimmed)) {
        try {
            // eslint-disable-next-line require-unicode-regexp -- Existing matcher patterns use legacy regex syntax and UTF-16 matching.
            return new RegExp(`^(?:${pattern})$`).test(claudeToolName(toolName));
        } catch {
            return false;
        }
    }

    const copilot = copilotToolName(toolName);
    // The literal `Task` is accepted for the subagent tool as well.
    const named = [toolName, copilot, claudeToolName(toolName), ...(copilot === 'task' ? ['Task'] : [])];

    return trimmed.split('|').some((token) => {
        const name = token.trim();

        return name === '*' || name === '**' || named.includes(name);
    });
}

/**
 * Whether a hook with a matcher fires for a tool. The matcher has to fit the whole tool name, as Copilot's name or
 * as the name this harness exposes. Hooks written the VS Code way for `PreToolUse` and `PermissionRequest` follow
 * Claude's matcher rules over Claude's tool names instead.
 */
export function toolMatches(hook: HookConfig, toolName: string): boolean {
    if (!hook.matcherText) {
        return true;
    }

    if (hook.vscodeFormat && (hook.event === 'preToolUse' || hook.event === 'permissionRequest')) {
        return claudeMatcher(hook.matcherText, toolName);
    }

    const { matcher } = hook;

    return matcher !== undefined && (matcher.test(copilotToolName(toolName)) || matcher.test(toolName));
}

/** Reads one hook entry. `reason` says why it is not a hook when it is not. */
export function parseHookEntry(
    raw: unknown,
    context: { event: HookEvent; vscodeFormat: boolean; source: HookSource; sourceFile: string; agent?: HookAgent },
): { hook?: HookConfig; reason?: string } {
    if (!isRecord(raw)) {
        return { reason: 'the entry is not an object' };
    }

    const { event, source, sourceFile } = context;
    const kind = raw.type === undefined ? 'command' : raw.type;

    if (kind !== 'command' && kind !== 'http' && kind !== 'prompt') {
        return { reason: `unknown type "${String(raw.type)}"` };
    }

    if (kind === 'prompt' && event !== 'sessionStart') {
        return { reason: 'a prompt hook is only supported on sessionStart' };
    }

    const timeoutMs = timeoutOf(raw);

    if (timeoutMs === -1) {
        return { reason: 'the timeout is not a positive number of seconds' };
    }

    const base: HookConfigBase = { event, vscodeFormat: context.vscodeFormat, timeoutMs, source, sourceFile };

    if (context.agent) {
        base.agent = context.agent;
    }

    if (raw.cwd !== undefined) {
        if (typeof raw.cwd !== 'string' || raw.cwd.trim().length === 0) {
            return { reason: '"cwd" is not a path' };
        }

        base.cwd = raw.cwd;
    }

    if (raw.env !== undefined) {
        const env = stringsOf(raw.env);

        if (!env) {
            return { reason: '"env" is not an object of strings' };
        }

        base.env = env;
    }

    if (raw.matcher !== undefined) {
        if (!MATCHER_EVENTS.has(event)) {
            return { reason: `event "${event}" takes no matcher` };
        }

        if (typeof raw.matcher !== 'string') {
            return { reason: '"matcher" is not a string' };
        }

        base.matcherText = raw.matcher;
        // A matcher written in Claude's format is read when a tool is matched, over Claude's tool names. `*` is
        // one of its patterns, and no regular expression.
        const claudeFormat = context.vscodeFormat && (event === 'preToolUse' || event === 'permissionRequest');

        if (!claudeFormat) {
            try {
                // eslint-disable-next-line require-unicode-regexp -- Existing matcher patterns use legacy regex syntax and UTF-16 matching.
                base.matcher = new RegExp(`^(?:${raw.matcher})$`);
            } catch {
                return { reason: `"matcher" is not a valid regular expression: ${raw.matcher}` };
            }
        }
    }

    if (kind === 'prompt') {
        if (typeof raw.prompt !== 'string' || raw.prompt.trim().length === 0) {
            return { reason: 'missing "prompt"' };
        }

        return { hook: { ...base, kind, prompt: raw.prompt } };
    }

    if (kind === 'http') {
        if (typeof raw.url !== 'string' || !/^https?:\/\//u.test(raw.url.toLowerCase())) {
            return { reason: 'missing "url", or not an http or https address' };
        }

        const headers = raw.headers === undefined ? undefined : stringsOf(raw.headers);

        if (raw.headers !== undefined && !headers) {
            return { reason: '"headers" is not an object of strings' };
        }

        const allowedEnvVars = raw.allowedEnvVars === undefined ? undefined : stringList(raw.allowedEnvVars);

        if (raw.allowedEnvVars !== undefined && !allowedEnvVars) {
            return { reason: '"allowedEnvVars" is not a list of variable names' };
        }

        return { hook: { ...base, kind, url: raw.url, headers, allowedEnvVars } };
    }

    // A command hook: `exec` with `args`, or a shell command from the field of this platform.
    if (raw.exec !== undefined) {
        if (typeof raw.exec !== 'string' || raw.exec.trim().length === 0) {
            return { reason: '"exec" is not an executable' };
        }

        if (COMMAND_FIELDS.some((field) => raw[field] !== undefined)) {
            return { reason: '"exec" cannot be combined with a command' };
        }

        const args = raw.args === undefined ? undefined : stringList(raw.args);

        if (raw.args !== undefined && !args) {
            return { reason: '"args" is not a list of strings' };
        }

        return { hook: { ...base, kind, program: raw.exec, args, field: 'exec' } };
    }

    const command = commandFieldOf(raw);

    if (!command) {
        return {
            reason: COMMAND_FIELDS.some((field) => raw[field] !== undefined)
                ? 'the entry names no command for this platform'
                : 'missing "command"',
        };
    }

    return { hook: { ...base, kind, program: command.program, field: command.field } };
}

/**
 * The entries of one event. Copilot's format lists the hooks of an event directly. The cross-tool
 * `.claude/settings.json` groups them by matcher instead, each group holding its own `hooks`; for an event that
 * takes a matcher, a group's matcher becomes the matcher of each hook in it that has none.
 */
function entriesOf(entries: unknown[], event: HookEvent): unknown[] {
    const flat: unknown[] = [];

    for (const entry of entries) {
        if (isRecord(entry) && Array.isArray(entry.hooks) && entry.type === undefined) {
            for (const inner of entry.hooks) {
                const inherits = MATCHER_EVENTS.has(event) && isRecord(inner) && inner.matcher === undefined;
                flat.push(inherits && entry.matcher !== undefined ? { ...inner, matcher: entry.matcher } : inner);
            }
        } else {
            flat.push(entry);
        }
    }

    return flat;
}

/**
 * Reads the `hooks` map of one file or block. A bad entry is dropped and reported; an unknown event, an event whose
 * hooks are not a list or a map that is not an object rejects the whole map.
 */
/** An entry that was dropped from a `hooks` map, before the file it came from is attached. */
type EntryIssue = Omit<HookIssue, 'file'>;

function parseHooksMap(
    map: unknown,
    context: { source: HookSource; sourceFile: string; agent?: HookAgent },
): { hooks: HookConfig[]; dropped: EntryIssue[]; error?: string } {
    if (!isRecord(map)) {
        return { hooks: [], dropped: [], error: '"hooks" is not an object' };
    }

    const hooks: HookConfig[] = [];
    const dropped: EntryIssue[] = [];

    for (const [key, entries] of Object.entries(map)) {
        const named = hookEventOf(key);

        if (!named) {
            return { hooks: [], dropped, error: `unknown event "${key}"` };
        }

        if (!Array.isArray(entries)) {
            return { hooks: [], dropped, error: `the hooks of "${key}" are not a list` };
        }

        const occurrences = new Map<string, number>();

        for (const entry of entriesOf(entries, named.event)) {
            const parsed = parseHookEntry(entry, { ...named, ...context });

            if (parsed.hook) {
                const digest = createHash('sha256').update(JSON.stringify(entry)).digest('hex');
                const count = occurrences.get(digest) ?? 0;
                occurrences.set(digest, count + 1);
                parsed.hook.entryId = `${key}:${digest}:${count}`;
                hooks.push(parsed.hook);
            } else {
                dropped.push({ event: key, reason: parsed.reason ?? 'invalid' });
            }
        }
    }

    return { hooks, dropped };
}

function readJson(file: string): { data: unknown; error?: string } {
    try {
        const data: unknown = parseJsonc(readFileSync(file, 'utf8'));

        return data === undefined
            ? { data, error: 'not valid JSON (comments and trailing commas are allowed)' }
            : { data };
    } catch (error) {
        return {
            data: undefined,
            error: `Cannot read the file: ${error instanceof Error ? error.message : String(error)}`,
        };
    }
}

function withFile(file: string, issues: EntryIssue[]): HookIssue[] {
    return issues.map((issue) => ({ file, ...issue }));
}

/** Where the hooks of a source go in a set. */
function targetOf(set: HookSet, source: HookSource): HookConfig[] {
    return source === 'workspace' ? set.workspace : set.always;
}

/** Reads one hook file: `{ version: 1, disableAllHooks?: boolean, hooks: { ... } }`. */
export function readHookFile(file: string, source: HookSource, agent?: HookAgent): HookSet {
    const set = emptyHookSet();
    set.files.push(file);
    const { data, error } = readJson(file);

    if (error) {
        return { ...set, errors: [{ file, reason: error }] };
    }

    if (!isRecord(data)) {
        return { ...set, errors: [{ file, reason: 'the file holds no JSON object' }] };
    }

    if (data.version !== 1) {
        return { ...set, errors: [{ file, reason: '"version" must be 1' }] };
    }

    const parsed = parseHooksMap(data.hooks, { source, sourceFile: file, agent });
    const base: HookSet = { ...set, dropped: withFile(file, parsed.dropped) };

    if (parsed.error) {
        return { ...base, errors: [{ file, reason: parsed.error }] };
    }

    if (data.disableAllHooks === true) {
        return { ...base, disabled: parsed.hooks.map((hook) => ({ hook, by: file })) };
    }

    targetOf(base, source).push(...parsed.hooks);

    return base;
}

/**
 * Reads the `hooks` block of a settings file, which is strict: one bad entry rejects the whole block. A top-level
 * `disableAllHooks` in such a file stops every hook but the policy ones, whatever file declares them.
 */
export function readInlineHooks(file: string, data: unknown, source: HookSource): HookSet {
    const set = emptyHookSet();

    if (!isRecord(data)) {
        return set;
    }

    set.files.push(file);
    set.allDisabled = data.disableAllHooks === true;

    if (data.hooks === undefined) {
        return set;
    }

    const parsed = parseHooksMap(data.hooks, { source, sourceFile: file });

    if (parsed.error || parsed.dropped.length > 0) {
        const first = parsed.dropped[0];
        const reason = parsed.error ?? `${first.event}: ${first.reason}`;

        return { ...set, errors: [{ file, reason }] };
    }

    targetOf(set, source).push(...parsed.hooks);

    return set;
}

function readSettingsFile(file: string, source: HookSource): HookSet {
    if (!existsSync(file) || !statSync(file).isFile()) {
        return emptyHookSet();
    }

    const { data, error } = readJson(file);

    // A settings file holds more than hooks. One that cannot be read is left to whoever else reads it.
    if (error) {
        return emptyHookSet();
    }

    return readInlineHooks(file, data, source);
}

/** The `.json` files of a folder, by name; none when there is no such folder. */
function jsonFiles(dir: string): string[] {
    let names: string[];

    try {
        names = readdirSync(dir);
    } catch {
        return [];
    }

    return names
        .filter((name) => name.endsWith('.json'))
        .sort((a, b) => Number(a > b) - Number(a < b))
        .map((name) => join(dir, name));
}

function statOrNull(path: string) {
    try {
        return statSync(path);
    } catch {
        return undefined;
    }
}

/** On POSIX systems a policy file counts only when root owns it and nobody else can write it, as Copilot requires. */
function isRootOwnedAndLocked(file: string): boolean {
    const stats = statOrNull(file);

    if (!stats) {
        return false;
    }

    if (process.getuid && stats.uid !== 0) {
        return false;
    }

    return (stats.mode & 0o022) === 0;
}

/** The policy hook files of this machine, in alphabetical order. */
export function policyHookFiles(): string[] {
    const files = jsonFiles(policyHookDir());

    return process.platform === 'win32' ? files : files.filter(isRootOwnedAndLocked);
}

/**
 * Finds every hook that applies to a workspace, from the Copilot locations. Policy hooks come first and always run,
 * then the user's own; the hooks of the open folder wait for trust, like its MCP servers. Hooks of plugins are not
 * read: this app has no plugins yet.
 */
export function discoverHooks(options: { workspaceRoot?: string; copilotHome: string; dataDir?: string }): HookSet {
    const { workspaceRoot, copilotHome, dataDir } = options;
    const userHooksDirs = [...new Set([join(copilotHome, 'hooks'), ...(dataDir ? [join(dataDir, 'hooks')] : [])])];
    const workspaceHooksDirs = workspaceRoot
        ? [join(workspaceRoot, '.github', 'hooks'), join(workspaceRoot, '.htp', 'hooks')]
        : [];
    const settings: [string, HookSource][] = [[join(copilotHome, 'settings.json'), 'user' as const]];

    for (const relative of [
        '.github/copilot/settings.json',
        '.github/copilot/settings.local.json',
        '.claude/settings.json',
        '.claude/settings.local.json',
    ]) {
        if (workspaceRoot) {
            settings.push([join(workspaceRoot, relative), 'workspace']);
        }
    }

    const parts: HookSet[] = [
        ...policyHookFiles().map((file) => readHookFile(file, 'policy')),
        ...userHooksDirs.flatMap(jsonFiles).map((file) => readHookFile(file, 'user')),
        ...settings.map(([file, source]) => readSettingsFile(file, source)),
        ...workspaceHooksDirs.flatMap(jsonFiles).map((file) => readHookFile(file, 'workspace')),
    ];
    const set = emptyHookSet();
    set.dirs = [policyHookDir(), ...userHooksDirs, ...workspaceHooksDirs];
    const disabling = parts.find((part) => part.allDisabled)?.files[0];
    set.allDisabled = disabling !== undefined;

    for (const part of parts) {
        set.errors.push(...part.errors);
        set.dropped.push(...part.dropped);
        set.files.push(...part.files);
        set.disabled.push(...part.disabled);

        for (const hook of [...part.always, ...part.workspace]) {
            if (set.allDisabled && hook.source !== 'policy') {
                set.disabled.push({ hook, by: disabling ?? '' });
            } else {
                targetOf(set, hook.source).push(hook);
            }
        }
    }

    return set;
}

/**
 * Reads the `hooks` block of a custom agent's front matter, which runs only while that agent is selected. It is an
 * event map, as in a hook file. An agent whose hooks cannot be read keeps running without them; the reasons come
 * back for the Customizations view.
 */
export function parseAgentHooks(
    data: Record<string, unknown>,
    agent: HookAgent,
): { hooks: HookConfig[]; issues: HookIssue[] } {
    if (data.hooks === undefined) {
        return { hooks: [], issues: [] };
    }

    const parsed = parseHooksMap(data.hooks, { source: 'agent', sourceFile: agent.sourceFile, agent });

    return {
        hooks: parsed.hooks,
        issues: [
            ...(parsed.error ? [{ file: agent.sourceFile, reason: parsed.error }] : []),
            ...withFile(agent.sourceFile, parsed.dropped),
        ],
    };
}

/**
 * The hooks that run in a session: those that always run, the folder's own once it is trusted, and the selected
 * agent's. A `disableAllHooks` setting leaves the policy hooks only.
 */
export function effectiveHooks(set: HookSet, options: { trusted: boolean; agent?: HookConfig[] }): HookConfig[] {
    if (set.allDisabled) {
        return set.always.filter((hook) => hook.source === 'policy');
    }

    const needsTrust = (hook: HookConfig): boolean => hook.source === 'workspace' || hook.agent?.scope === 'workspace';

    return [...set.always, ...set.workspace, ...(options.agent ?? [])].filter(
        (hook) => !hook.disabledByUser && (options.trusted || !needsTrust(hook)),
    );
}

/** The hooks of one event, in the order they run. A `matcher` is tested against the whole `value`. */
export function hooksFor(hooks: HookConfig[], event: HookEvent, value?: string): HookConfig[] {
    return hooks.filter(
        (hook) => hook.event === event && (!hook.matcher || value === undefined || hook.matcher.test(value)),
    );
}

/** One line about what a hook runs, for the Customizations view. */
export function hookSummary(hook: HookConfig): string {
    if (hook.kind === 'http') {
        return hook.url;
    }

    if (hook.kind === 'prompt') {
        return hook.prompt;
    }

    return hook.field === 'exec' ? [hook.program, ...(hook.args ?? [])].join(' ') : hook.program;
}

/** Hooks as the Customizations view lists them: each with whether it runs now, and why not when it does not. */
export function hookInfos(
    hooks: HookConfig[],
    options: { trusted: boolean; disabledBy?: Map<HookConfig, string>; disabledAgents?: Set<string> },
): HookInfo[] {
    return hooks.map((hook) => {
        const info: HookInfo = {
            event: hook.event,
            kind: hook.kind,
            source: hook.source,
            sourceFile: hook.sourceFile,
            summary: hookSummary(hook),
            ...(hook.matcherText === undefined ? {} : { matcher: hook.matcherText }),
            ...(hook.agent ? { agent: { id: hook.agent.id, name: hook.agent.name } } : {}),
            enabled: true,
            ...(hook.toggleId !== undefined ? { toggleId: hook.toggleId, disabledByUser: hook.disabledByUser } : {}),
        };

        if (hook.disabledByUser) {
            return { ...info, enabled: false, error: 'Disabled in Customizations' };
        }

        if (hook.agent && options.disabledAgents?.has(hook.agent.id)) {
            return { ...info, enabled: false, error: 'The agent is disabled in Customizations' };
        }

        if (options.disabledBy?.has(hook)) {
            return { ...info, enabled: false, error: `Disabled by disableAllHooks in ${options.disabledBy.get(hook)}` };
        }

        const needsTrust = hook.source === 'workspace' || hook.agent?.scope === 'workspace';

        return needsTrust && !options.trusted ? { ...info, enabled: false, error: HOOKS_WAITING_FOR_TRUST } : info;
    });
}

/** Every hook of a set on one list, the ones that run first: for the view and the fingerprint. */
export function allHooks(set: HookSet, agentHooks: HookConfig[] = []): HookConfig[] {
    return [...set.always, ...set.workspace, ...agentHooks, ...set.disabled.map((entry) => entry.hook)];
}

export function applyHookPreferences(hooks: HookConfig[], disabled: ReadonlySet<string>): void {
    for (const hook of hooks) {
        if (hook.source !== 'policy' && hook.entryId) {
            Object.assign(hook, customizationToggle(disabled, 'hook', hook.sourceFile, hook.entryId));
        }
    }
}
