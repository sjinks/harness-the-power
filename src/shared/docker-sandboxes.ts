export const DOCKER_WORKSPACE_DIRECTORY = '/workspace';
export const DEFAULT_DOCKER_IMAGE = 'node:22-slim';

export interface DockerSandboxProfile {
    id: string;
    name: string;
    image: string;
    mounts: { source: string; target: string; readOnly: boolean }[];
    env: Record<string, string>;
    privateTmpVolume?: boolean;
    memoryMiB?: number;
    cpus?: number;
    pidsLimit?: number;
}

export interface DockerSandboxSettings {
    profiles: DockerSandboxProfile[];
    assignments: { workspacePath: string; profileId: string }[];
}
