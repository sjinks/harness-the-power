/** A trusted, explicitly composed renderer contribution; not a third-party plugin ABI. */
export type SlashCommandName = `/${string}`;

export interface SlashCommandStatus {
    readonly hasSession: boolean;
    readonly running: boolean;
    readonly routerId?: string;
    readonly modelId?: string;
}

export interface SlashCommand<Context> {
    readonly kind: 'host-action';
    readonly id: SlashCommandName;
    readonly detail: string;
    readonly icon: string;
    readonly progress: string;
    readonly scope: 'session' | 'any';
    readonly arguments: 'none' | 'text';
    readonly duringRun: boolean | ((args: string) => boolean);
    readonly blockDuringSessionAction: boolean;
    /** Visibility is a suggestion policy, not authorization to execute the command. */
    readonly discover?: (status: SlashCommandStatus) => boolean;
    readonly refusal?: (status: SlashCommandStatus) => string | undefined;
    readonly run: (context: Context, args: string) => Promise<void>;
}

export interface SlashCommandPlugin<Context> {
    readonly id: `${string}.${string}`;
    readonly commands: readonly SlashCommand<Context>[];
}

export type RegisteredSlashCommand<Context> = SlashCommand<Context> & {
    readonly pluginId: SlashCommandPlugin<Context>['id'];
};

const pluginIdPattern = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/u;
const commandIdPattern = /^\/[a-z][a-z0-9_-]*(?::[a-z][a-z0-9_-]*)*$/u;

function nonempty(value: unknown): boolean {
    return typeof value === 'string' && value.trim().length > 0;
}

function record(value: unknown): Record<string, unknown> | undefined {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return undefined;
    }

    return value as Record<string, unknown>;
}

function validatePlugin(value: unknown): void {
    const plugin = record(value);

    if (
        !plugin ||
        typeof plugin.id !== 'string' ||
        !pluginIdPattern.test(plugin.id) ||
        !Array.isArray(plugin.commands)
    ) {
        throw new Error('Invalid slash command plugin.');
    }
}

function validateCommand(value: unknown, pluginId: string): void {
    const command = record(value);

    if (
        !command ||
        typeof command.id !== 'string' ||
        !commandIdPattern.test(command.id) ||
        command.kind !== 'host-action' ||
        !nonempty(command.detail) ||
        !nonempty(command.icon) ||
        !nonempty(command.progress) ||
        (command.scope !== 'session' && command.scope !== 'any') ||
        (command.arguments !== 'none' && command.arguments !== 'text') ||
        (typeof command.duringRun !== 'boolean' && typeof command.duringRun !== 'function') ||
        typeof command.blockDuringSessionAction !== 'boolean' ||
        (command.discover !== undefined && typeof command.discover !== 'function') ||
        (command.refusal !== undefined && typeof command.refusal !== 'function') ||
        typeof command.run !== 'function'
    ) {
        throw new Error(`Invalid slash command in plugin ${pluginId}: ${JSON.stringify(command?.id)}`);
    }
}

/** Validate all contributions before any action can run. Order is menu order; collisions never overwrite an action. */
export function collectSlashCommands<Context>(
    plugins: readonly SlashCommandPlugin<Context>[],
): readonly RegisteredSlashCommand<Context>[] {
    const pluginIds = new Set<string>();
    const owners = new Map<string, string>();
    const commands: RegisteredSlashCommand<Context>[] = [];

    for (const plugin of plugins) {
        validatePlugin(plugin);

        if (pluginIds.has(plugin.id)) {
            throw new Error(`Duplicate slash command plugin ID: ${plugin.id}`);
        }

        pluginIds.add(plugin.id);

        for (const command of plugin.commands) {
            validateCommand(command, plugin.id);

            const owner = owners.get(command.id);

            if (owner !== undefined) {
                throw new Error(`Duplicate slash command ${command.id}: ${owner} and ${plugin.id}`);
            }

            owners.set(command.id, plugin.id);
            commands.push(Object.freeze({ ...command, pluginId: plugin.id }));
        }
    }

    return Object.freeze(commands);
}

export function parseSlashCommand<Context>(commands: readonly RegisteredSlashCommand<Context>[], raw: string) {
    const text = raw.trim();
    const [name] = text.split(/\s/u, 1);
    const command = commands.find(({ id }) => id === name.toLowerCase());

    return command ? { command, args: text.slice(name.length).trim() } : undefined;
}

export function discoverSlashCommands<Context>(
    commands: readonly RegisteredSlashCommand<Context>[],
    status: SlashCommandStatus,
): readonly RegisteredSlashCommand<Context>[] {
    return commands.filter((command) => command.discover?.(status) ?? true);
}

/** One admission policy for the composer and direct host controls. Runtime authorization remains authoritative. */
export function slashCommandRefusal<Context>(
    command: SlashCommand<Context>,
    status: SlashCommandStatus,
    args: string,
): string | undefined {
    const refused = command.refusal?.(status);

    if (refused) {
        return refused;
    }

    if (!status.hasSession && command.scope === 'session') {
        return 'Open a conversation first.';
    }

    if (status.running && !(typeof command.duringRun === 'function' ? command.duringRun(args) : command.duringRun)) {
        return 'Wait for the current turn to finish.';
    }

    if (args && command.arguments === 'none') {
        return `${command.id} takes no arguments.`;
    }

    return undefined;
}
