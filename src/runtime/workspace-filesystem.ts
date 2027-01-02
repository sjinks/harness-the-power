import { realpathSync, statSync } from 'node:fs';
import { posix } from 'node:path';
import { LocalFilesystem, PermissionError } from '@mastra/core/workspace';
import type { ExternalFolderGrant } from '../shared/protocol.js';
import { DockerScratchFilesystem, isDockerScratchPath } from './docker-scratch/filesystem.js';

/** Keep each external folder tied to the canonical path the user approved. */
function currentFolder(grant: ExternalFolderGrant): boolean {
    try {
        return realpathSync.native(grant.path) === grant.path && statSync(grant.path).isDirectory();
    } catch {
        return false;
    }
}

/** Mastra uses the expanded filesystem for reads and a separately contained filesystem for mutations. */
export class WorkspaceFilesystem extends LocalFilesystem {
    readonly #writer: LocalFilesystem;
    readonly #grants: () => readonly ExternalFolderGrant[];

    public constructor(
        basePath: string,
        grants: () => readonly ExternalFolderGrant[],
        private readonly dockerWorkspaceDirectory?: string,
        private readonly dockerScratch?: DockerScratchFilesystem,
    ) {
        super({ basePath });
        this.#writer = new LocalFilesystem({ basePath });
        this.#grants = grants;
    }

    public async getCommandCwd(): Promise<string | undefined> {
        return this.dockerWorkspaceDirectory;
    }

    public isContainerOnlyPath(path: string): boolean {
        const workspace = this.dockerWorkspaceDirectory;

        // An explicit workspace mount wins when an absolute name lies inside
        // it (including a synthetic mount under /tmp). A path which starts in
        // scratch and traverses towards the workspace is still rejected as scratch.
        return (
            workspace !== undefined &&
            path !== workspace &&
            !path.startsWith(`${workspace}/`) &&
            isDockerScratchPath(path)
        );
    }

    public revokeDockerScratch(): void {
        this.dockerScratch?.revoke();
    }

    #scratch(path: string): DockerScratchFilesystem | undefined {
        if (!this.isContainerOnlyPath(path)) {
            return undefined;
        }

        if (!this.dockerScratch) {
            throw new PermissionError(path, 'access (Docker scratch or Docker /tmp is unavailable for this sandbox)');
        }

        return this.dockerScratch;
    }

    #path(path: string): string {
        if (!this.dockerWorkspaceDirectory || !path.startsWith('/')) {
            return path;
        }

        const containerPath = posix.normalize(path);
        const within = (root: string, candidate: string) => candidate === root || candidate.startsWith(`${root}/`);

        // Docker's mounted workspace namespace takes precedence over all host absolute paths.
        if (within(this.dockerWorkspaceDirectory, path) || within(this.dockerWorkspaceDirectory, containerPath)) {
            if (!within(this.dockerWorkspaceDirectory, containerPath) || path.includes('\\')) {
                throw new PermissionError(path, 'access (use a path contained in the Docker workspace)');
            }

            return posix.relative(this.dockerWorkspaceDirectory, containerPath) || '.';
        }

        return path;
    }

    #reader(): void {
        this.setAllowedPaths(
            this.#grants()
                .filter(currentFolder)
                .map(({ path }) => path),
        );
    }

    #writable(): LocalFilesystem {
        this.#writer.setAllowedPaths(
            this.#grants()
                .filter((grant) => grant.access === 'write' && currentFolder(grant))
                .map(({ path }) => path),
        );

        return this.#writer;
    }

    public override resolveAbsolutePath(path: string): string | undefined {
        // No host path exists for container scratch. Throw rather than return a
        // fallback host path, including in the SDK's native LSP tools.
        if (this.isContainerOnlyPath(path)) {
            throw new PermissionError(
                path,
                'resolve a host path (language servers are unavailable for container-only Docker scratch)',
            );
        }

        this.#reader();

        try {
            return super.resolveAbsolutePath(this.#path(path));
        } catch {
            return undefined;
        }
    }

    /** A reusable path for model-facing receipts, separate from host paths needed by LSP. */
    public resolveModelPath(path: string): string | undefined {
        const scratch = this.#scratch(path);

        if (scratch) {
            return scratch.modelPath(path);
        }

        const resolved = this.resolveAbsolutePath(path);

        if (!resolved || !this.dockerWorkspaceDirectory) {
            return resolved;
        }

        const mappedPath = this.#path(path);

        return mappedPath === path ? path : posix.join(this.dockerWorkspaceDirectory, mappedPath);
    }

    public override async exists(path: string): Promise<boolean> {
        try {
            const scratch = this.#scratch(path);

            if (scratch) {
                return await scratch.exists(path);
            }

            this.#reader();

            return await super.exists(this.#path(path));
        } catch (error) {
            // Language servers walk up from a file looking for project markers.
            if (error instanceof PermissionError) {
                return false;
            }

            throw error;
        }
    }

    public override readFile(...[path, ...args]: Parameters<LocalFilesystem['readFile']>) {
        const scratch = this.#scratch(path);

        if (scratch) {
            return scratch.readFile(path, ...args);
        }

        this.#reader();

        return super.readFile(this.#path(path), ...args);
    }

    public override stat(...[path, ...args]: Parameters<LocalFilesystem['stat']>) {
        const scratch = this.#scratch(path);

        if (scratch) {
            return scratch.stat(path, ...args);
        }

        this.#reader();

        return super.stat(this.#path(path), ...args);
    }

    public override readdir(...[path, ...args]: Parameters<LocalFilesystem['readdir']>) {
        const scratch = this.#scratch(path);

        if (scratch) {
            return scratch.readdir(path, ...args);
        }

        this.#reader();

        return super.readdir(this.#path(path), ...args);
    }

    public override realpath(...[path, ...args]: Parameters<LocalFilesystem['realpath']>) {
        const scratch = this.#scratch(path);

        if (scratch) {
            return scratch.realpath(path, ...args);
        }

        this.#reader();

        return super.realpath(this.#path(path), ...args);
    }

    public override writeFile(...[path, ...args]: Parameters<LocalFilesystem['writeFile']>) {
        const scratch = this.#scratch(path);

        if (scratch) {
            return scratch.writeFile(path, ...args);
        }

        return this.#writable().writeFile(this.#path(path), ...args);
    }

    public override appendFile(...[path, ...args]: Parameters<LocalFilesystem['appendFile']>) {
        const scratch = this.#scratch(path);

        if (scratch) {
            return scratch.appendFile(path, ...args);
        }

        return this.#writable().appendFile(this.#path(path), ...args);
    }

    public override deleteFile(...[path, ...args]: Parameters<LocalFilesystem['deleteFile']>) {
        const scratch = this.#scratch(path);

        if (scratch) {
            return scratch.deleteFile(path, ...args);
        }

        return this.#writable().deleteFile(this.#path(path), ...args);
    }

    public override mkdir(...[path, ...args]: Parameters<LocalFilesystem['mkdir']>) {
        const scratch = this.#scratch(path);

        if (scratch) {
            return scratch.mkdir(path, ...args);
        }

        return this.#writable().mkdir(this.#path(path), ...args);
    }

    public override rmdir(...[path, ...args]: Parameters<LocalFilesystem['rmdir']>) {
        const scratch = this.#scratch(path);

        if (scratch) {
            return scratch.rmdir(path, ...args);
        }

        return this.#writable().rmdir(this.#path(path), ...args);
    }

    public override copyFile(...[source, destination, options]: Parameters<LocalFilesystem['copyFile']>) {
        if (this.isContainerOnlyPath(source) || this.isContainerOnlyPath(destination)) {
            throw new PermissionError(source, 'copy/move (use execute_command for container scratch copy or move)');
        }

        return this.#writable().copyFile(this.#path(source), this.#path(destination), options);
    }

    public override moveFile(...[source, destination, options]: Parameters<LocalFilesystem['moveFile']>) {
        if (this.isContainerOnlyPath(source) || this.isContainerOnlyPath(destination)) {
            throw new PermissionError(source, 'copy/move (use execute_command for container scratch copy or move)');
        }

        return this.#writable().moveFile(this.#path(source), this.#path(destination), options);
    }
}
