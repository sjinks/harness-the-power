import { localSandboxBackend } from './local.js';
import { dockerSandboxBackend } from './docker.js';
import { SandboxBackendRegistry } from './registry.js';

export function createBuiltinSandboxBackends(): SandboxBackendRegistry {
    return new SandboxBackendRegistry([localSandboxBackend, dockerSandboxBackend]);
}
