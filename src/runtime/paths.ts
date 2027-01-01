import { homedir } from 'node:os';
import { join } from 'node:path';

export interface RuntimePaths {
    /** Electron `userData` directory (or `HTP_DATA_DIR`): database, settings, logs. */
    dataDir: string;
    /** Directory the harness was launched from; its `.env` is loaded at startup. */
    appRoot: string;
    home: string;
    /** `$COPILOT_HOME`, defaulting to `~/.copilot`. Copilot-compatible user configuration is read from here. */
    copilotHome: string;
}

export function resolvePaths(env: NodeJS.ProcessEnv = process.env): RuntimePaths {
    const home = homedir();

    return {
        dataDir: env.HTP_DATA_DIR ?? join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'harness-the-power'),
        appRoot: env.HTP_APP_ROOT ?? process.cwd(),
        home,
        copilotHome: env.COPILOT_HOME ?? join(home, '.copilot'),
    };
}
