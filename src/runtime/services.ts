import { join } from 'node:path';
import type { WorkflowService } from './workflows/service.js';
import type { McpManager } from './mcp.js';
import type { OllamaGateway } from './models.js';
import type { SettingsStore } from './settings.js';
import type { Logger } from './log.js';
import type { RuntimePaths } from './paths.js';
import type { AutomationService } from './automations.js';
import type { WorkspaceManager } from './workspaces.js';
import type { TelegramService } from './telegram.js';
import type { A2aListener } from './integrations/a2a/listener.js';
import type { AgentMemory } from './agent-memory.js';
import type { ModelCapabilitiesStore } from './model-capabilities.js';

/** Everything the HTTP routes need, published only when runtime initialization is complete. */
export interface RuntimeServices {
    appVersion: string;
    paths: RuntimePaths;
    settings: SettingsStore;
    modelCapabilities: ModelCapabilitiesStore;
    mcp: McpManager;
    ollama: OllamaGateway;
    log: Logger;
    providerApiKey?: (provider: string) => string | undefined;
    /** Set once the Mastra instance exists; the controller registry lives on it. */
    workspaces: WorkspaceManager;
    automations: AutomationService;
    workflows: WorkflowService;
    agentMemory: AgentMemory;
    telegram: TelegramService;
    a2a: A2aListener;
}

/** Roots the renderer may read and write: open workspaces and the user's agent configuration folders. */
export function editableRoots(services: RuntimeServices): string[] {
    const { paths } = services;

    return [
        ...services.workspaces.list().map((workspace) => workspace.path!),
        paths.copilotHome,
        join(paths.home, '.agents'),
        join(paths.home, '.claude'),
        join(paths.home, '.codex'),
        paths.dataDir,
    ];
}
