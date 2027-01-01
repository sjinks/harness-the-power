import { mergeEnvironment } from './env.js';

/** Variable names the agent's shell inherits from the harness process. */
const INHERITED = [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'SHELL',
    'TERM',
    'COLORTERM',
    'TMPDIR',
    'TEMP',
    'TMP',
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'SSH_AUTH_SOCK',
    'KUBECONFIG',
    'NVM_DIR',
    'PNPM_HOME',
    'CARGO_HOME',
    'GOPATH',
    'GOROOT',
    'JAVA_HOME',
    'DOTNET_ROOT',
    'ANDROID_HOME',
    'ANDROID_SDK_ROOT',
] as const;

/** Prefixes inherited as a family. */
const INHERITED_PREFIXES = ['LC_', 'XDG_', 'DBUS_', 'GPG_', 'NVM_', 'npm_config_', 'PYTHON', 'VIRTUAL_ENV', 'CONDA'];

/**
 * Builds the environment for commands the agent runs. It is an allowlist on purpose: credentials the harness loads
 * from `.env` for model providers stay out of the agent's shell unless the user exports them there themselves.
 */
export function sandboxEnvironment(
    env: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
    const normalized = mergeEnvironment([env], platform);
    const result: NodeJS.ProcessEnv = {
        PATH: normalized.PATH ?? (platform === 'win32' ? '' : '/usr/local/bin:/usr/bin:/bin'),
    };

    for (const [key, value] of Object.entries(normalized)) {
        if (value === undefined) {
            continue;
        }

        if (
            (INHERITED as readonly string[]).includes(key) ||
            INHERITED_PREFIXES.some((prefix) => key.startsWith(platform === 'win32' ? prefix.toUpperCase() : prefix))
        ) {
            result[key] = value;
        }
    }

    return result;
}
