import { realpathSync, statSync } from 'node:fs';
import { posix } from 'node:path';
import { LocalFilesystem, PermissionError } from '@mastra/core/workspace';
import type { ExternalFolderGrant } from '../shared/protocol.js';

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
    ) {
        super({ basePath });
        this.#writer = new LocalFilesystem({ basePath });
        this.#grants = grants;
    }

    public async getCommandCwd(): Promise<string | undefined> {
        return this.dockerWorkspaceDirectory;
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

        if (within('/tmp', path) || within('/tmp', containerPath)) {
            throw new PermissionError(
                path,
                'access (Docker /tmp is not available to host file tools; use execute_command inside the sandbox or a workspace-relative path)',
            );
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
        this.#reader();

        try {
            return super.resolveAbsolutePath(this.#path(path));
        } catch {
            return undefined;
        }
    }

    /** A reusable path for model-facing receipts, separate from host paths needed by LSP. */
    public resolveModelPath(path: string): string | undefined {
        const resolved = this.resolveAbsolutePath(path);

        if (!resolved || !this.dockerWorkspaceDirectory) {
            return resolved;
        }

        const mappedPath = this.#path(path);

        return mappedPath === path ? path : posix.join(this.dockerWorkspaceDirectory, mappedPath);
    }

    public override async exists(path: string): Promise<boolean> {
        this.#reader();

        try {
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
        this.#reader();

        return super.readFile(this.#path(path), ...args);
    }

    public override stat(...[path, ...args]: Parameters<LocalFilesystem['stat']>) {
        this.#reader();

        return super.stat(this.#path(path), ...args);
    }

    public override readdir(...[path, ...args]: Parameters<LocalFilesystem['readdir']>) {
        this.#reader();

        return super.readdir(this.#path(path), ...args);
    }

    public override realpath(...[path, ...args]: Parameters<LocalFilesystem['realpath']>) {
        this.#reader();

        return super.realpath(this.#path(path), ...args);
    }

    public override writeFile(...[path, ...args]: Parameters<LocalFilesystem['writeFile']>) {
        return this.#writable().writeFile(this.#path(path), ...args);
    }

    public override appendFile(...[path, ...args]: Parameters<LocalFilesystem['appendFile']>) {
        return this.#writable().appendFile(this.#path(path), ...args);
    }

    public override deleteFile(...[path, ...args]: Parameters<LocalFilesystem['deleteFile']>) {
        return this.#writable().deleteFile(this.#path(path), ...args);
    }

    public override mkdir(...[path, ...args]: Parameters<LocalFilesystem['mkdir']>) {
        return this.#writable().mkdir(this.#path(path), ...args);
    }

    public override rmdir(...[path, ...args]: Parameters<LocalFilesystem['rmdir']>) {
        return this.#writable().rmdir(this.#path(path), ...args);
    }

    public override copyFile(...[source, destination, options]: Parameters<LocalFilesystem['copyFile']>) {
        return this.#writable().copyFile(this.#path(source), this.#path(destination), options);
    }

    public override moveFile(...[source, destination, options]: Parameters<LocalFilesystem['moveFile']>) {
        return this.#writable().moveFile(this.#path(source), this.#path(destination), options);
    }
}
