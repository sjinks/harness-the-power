import { realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import type { RequestContext } from '@mastra/core/request-context';
import { PermissionError } from '@mastra/core/workspace';
import type { SandboxBinding } from './registry.js';

export type ResolveSandboxBinding = (requestContext?: RequestContext) => Promise<SandboxBinding>;

/** The selected backend must explicitly map a host path; isolated backends may only map the project. */
export function resolveHostLspPath(binding: SandboxBinding, workspacePath: string, path: string): string {
    const { hostLsp } = binding.filePolicy;

    if (hostLsp === 'unavailable') {
        throw new PermissionError(path, 'inspect (language servers are unavailable for the selected sandbox)');
    }

    const mapped = binding.filesystem.resolveAbsolutePath?.(path);

    if (!mapped || !isAbsolute(mapped)) {
        throw new PermissionError(path, 'resolve a mapped host path for language servers');
    }

    if (hostLsp === 'project-only') {
        let within: string;
        let canonical: string;

        try {
            canonical = realpathSync.native(mapped);
            within = relative(realpathSync.native(workspacePath), canonical);
        } catch {
            throw new PermissionError(path, 'resolve a mapped host path in the project for language servers');
        }

        if (within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) {
            throw new PermissionError(path, 'resolve a mapped host path in the project for language servers');
        }

        return canonical;
    }

    return mapped;
}
