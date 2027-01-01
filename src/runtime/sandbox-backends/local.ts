import { LocalSandbox } from '@mastra/core/workspace';
import { z } from 'zod';
import { sandboxEnvironment } from '../sandbox-env.js';
import { WorkspaceFilesystem } from '../workspace-filesystem.js';
import { defineSandboxBackend } from './registry.js';
import { createSandboxBinding } from './binding.js';

export const localSandboxBackend = defineSandboxBackend({
    id: 'htp.local',
    configSchema: z.undefined(),
    create(context) {
        const sandbox = new LocalSandbox({
            workingDirectory: context.workspacePath,
            env: sandboxEnvironment(context.localEnvironment),
            timeout: 600_000,
        });
        let revoked = false;
        const filesystem = new WorkspaceFilesystem(context.workspacePath, () => context.externalFolders(!revoked));
        const revoke = (): void => {
            revoked = true;
        };

        return createSandboxBinding({
            sandbox,
            filesystem,
            filePolicy: { isolation: 'host', temporaryAccess: 'host-grant', hostLsp: 'agent-filesystem' },
            revoke,
        });
    },
});
