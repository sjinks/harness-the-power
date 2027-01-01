import type { WorkspaceFilesystem, WorkspaceSandbox } from '@mastra/core/workspace';
import type { z } from 'zod';
import type { ExternalFolderGrant } from '../../shared/protocol.js';

export type SandboxBackendId = `${string}.${string}`;

export type SandboxOwner = { readonly kind: 'workspace' } | { readonly kind: 'chat'; readonly threadId: string };

/** Only the workspace and grants the host already authorized are available to a backend. */
export interface SandboxContext {
    readonly workspacePath: string;
    readonly owner: SandboxOwner;
    readonly localEnvironment: NodeJS.ProcessEnv;
    readonly externalFolders: (includeHostTemporaryDirectory: boolean) => readonly ExternalFolderGrant[];
    readonly temporaryAccessEnabled: () => boolean;
}

/** An isolated backend must never inherit the implicit host temporary directory grant. */
export type SandboxFilePolicy =
    | {
          readonly isolation: 'host';
          readonly temporaryAccess: 'host-grant';
          readonly hostLsp: 'agent-filesystem';
      }
    | {
          readonly isolation: 'isolated';
          readonly temporaryAccess: 'native' | 'none';
          readonly hostLsp: 'project-only' | 'unavailable';
      };

/** One command sandbox and its matching, policy-aware agent filesystem. */
export interface SandboxBinding {
    readonly sandbox: WorkspaceSandbox;
    readonly filesystem: WorkspaceFilesystem;
    readonly filePolicy: SandboxFilePolicy;
    /** Backend-specific model guidance, evaluated with live access policy. */
    instructions?(): readonly string[];
    /** Revoke live temporary access before retiring the binding. The host stops dispatching new operations. */
    revoke(): void;
    /** Destroy this exact dynamically owned binding, not other instances of the same profile. */
    dispose(): Promise<void>;
}

/** Internal host-selected backend; construction is synchronous and does not start external resources. */
export interface SandboxBackendDefinition<Config> {
    readonly id: SandboxBackendId;
    readonly configSchema: z.ZodType<Config>;
    create(context: SandboxContext, config: Config): SandboxBinding;
}

export interface SandboxBackend {
    readonly id: SandboxBackendId;
    parseConfig(config: unknown): unknown;
    create(context: SandboxContext, config: unknown): SandboxBinding;
}

/** Retain the backend's concrete config type inside the validation boundary. */
export function defineSandboxBackend<Config>(definition: SandboxBackendDefinition<Config>): SandboxBackend {
    return {
        id: definition.id,
        parseConfig: (config) => definition.configSchema.parse(config),
        create: (context, config) => definition.create(context, definition.configSchema.parse(config)),
    };
}

const backendIdPattern = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/u;

/** Explicit built-in registry; never substitute the host backend for an unavailable isolated one. */
export class SandboxBackendRegistry {
    readonly #backends = new Map<string, SandboxBackend>();

    public constructor(backends: readonly SandboxBackend[]) {
        for (const backend of backends) {
            if (!backendIdPattern.test(backend.id)) {
                throw new Error(`Invalid sandbox backend ID: ${JSON.stringify(backend.id)}`);
            }

            if (this.#backends.has(backend.id)) {
                throw new Error(`Duplicate sandbox backend ID: ${backend.id}`);
            }

            this.#backends.set(backend.id, backend);
        }
    }

    #backend(id: string): SandboxBackend {
        const backend = this.#backends.get(id);

        if (!backend) {
            throw new Error(`Sandbox backend ${JSON.stringify(id)} is unavailable. Choose an available sandbox.`);
        }

        return backend;
    }

    public parseConfig(id: string, config: unknown): unknown {
        return this.#backend(id).parseConfig(config);
    }

    public create(id: string, context: SandboxContext, config: unknown): SandboxBinding {
        const binding = this.#backend(id).create(context, config);

        // Check the methods the SDK's foreground/background, output and kill tools actually call.
        const processes = binding.sandbox.processes;

        if (
            typeof binding.sandbox.executeCommand !== 'function' ||
            typeof processes?.spawn !== 'function' ||
            typeof processes.get !== 'function' ||
            typeof processes.kill !== 'function'
        ) {
            throw new Error(`Sandbox backend ${id} must support commands and managed processes.`);
        }

        return binding;
    }
}
