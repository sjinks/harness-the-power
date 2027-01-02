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
            sandbox.privateTmpProvisioned,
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
                temporaryAccess: sandbox.scratchProvisioned || sandbox.privateTmpProvisioned ? 'native' : 'none',
                hostLsp: 'project-only',
            },
            instructions: () => [
                '- Use /workspace for project files. Docker scratch is shared with this sandbox’s shell commands; LSP cannot access container-only scratch files.',
                sandbox.privateTmpProvisioned && context.temporaryAccessEnabled()
                    ? '- Docker /tmp file tools are enabled for the private Docker volume (Linux Node 22+ required). Use normal /tmp paths; explicit TMPDIR settings are preserved.'
                    : '- Docker /tmp is command-only unless the Private /tmp volume profile option and temporary access are both enabled.',
                sandbox.scratchProvisioned && context.temporaryAccessEnabled()
                    ? '- Docker scratch file tools are also enabled for /htp-scratch (Linux Node 22+ required).'
                    : '- /htp-scratch file tools are disabled or unavailable; use sandbox commands or workspace-relative paths.',
            ],
            revoke: () => scratch.revoke(),
        });
    },
});
