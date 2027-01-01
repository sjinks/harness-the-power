import { DOCKER_WORKSPACE_DIRECTORY, type DockerSandboxProfile } from '../../shared/docker-sandboxes.js';
import { createDockerSandbox, dockerSandboxProfileSchema } from '../docker-sandboxes.js';
import { WorkspaceFilesystem } from '../workspace-filesystem.js';
import { DockerScratchFilesystem } from '../docker-scratch/filesystem.js';
import { createSandboxBinding } from './binding.js';
import { defineSandboxBackend } from './registry.js';
import type { SandboxProfileSelection } from './selection.js';

/** Convert the legacy saved Docker profile at the settings boundary, not in the controller. */
export function dockerProfileSelection(profile: DockerSandboxProfile): SandboxProfileSelection {
    return { id: profile.id, backendId: 'htp.docker', config: profile };
}

export const dockerSandboxBackend = defineSandboxBackend({
    id: 'htp.docker',
    configSchema: dockerSandboxProfileSchema,
    create(context, profile) {
        const sandbox = createDockerSandbox(context.workspacePath, profile, context.temporaryAccessEnabled());
        const scratch = new DockerScratchFilesystem(
            sandbox,
            sandbox.scratchProvisioned,
            context.temporaryAccessEnabled,
        );
        const filesystem = new WorkspaceFilesystem(
            context.workspacePath,
            () => context.externalFolders(false),
            DOCKER_WORKSPACE_DIRECTORY,
            scratch,
        );

        return createSandboxBinding({
            sandbox,
            filesystem,
            filePolicy: {
                isolation: 'isolated',
                temporaryAccess: sandbox.scratchProvisioned ? 'native' : 'none',
                hostLsp: 'project-only',
            },
            instructions: () => [
                '- Docker /tmp remains command-only. Use /workspace for project files, or the dedicated container-owned /htp-scratch for temporary files.',
                sandbox.scratchProvisioned && context.temporaryAccessEnabled()
                    ? '- Docker scratch file tools are enabled for /htp-scratch (Linux Node 22+ required). It is shared with this sandbox’s commands; inspect TMPDIR before using it. LSP does not support container-only scratch files.'
                    : '- Docker scratch file tools are disabled or unavailable; use sandbox commands or workspace-relative paths.',
            ],
            revoke: () => scratch.revoke(),
        });
    },
});
