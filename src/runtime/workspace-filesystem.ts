import { realpathSync, statSync } from 'node:fs';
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
        private readonly commandDirectory?: string,
    ) {
        super({ basePath });
        this.#writer = new LocalFilesystem({ basePath });
        this.#grants = grants;
    }

    public async getCommandCwd(): Promise<string | undefined> {
        return this.commandDirectory;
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

        return super.resolveAbsolutePath(path);
    }

    public override async exists(path: string): Promise<boolean> {
        this.#reader();

        try {
            return await super.exists(path);
        } catch (error) {
            // Language servers walk up from a file looking for project markers.
            if (error instanceof PermissionError) {
                return false;
            }

            throw error;
        }
    }

    public override readFile(...args: Parameters<LocalFilesystem['readFile']>) {
        this.#reader();

        return super.readFile(...args);
    }

    public override stat(...args: Parameters<LocalFilesystem['stat']>) {
        this.#reader();

        return super.stat(...args);
    }

    public override readdir(...args: Parameters<LocalFilesystem['readdir']>) {
        this.#reader();

        return super.readdir(...args);
    }

    public override realpath(...args: Parameters<LocalFilesystem['realpath']>) {
        this.#reader();

        return super.realpath(...args);
    }

    public override writeFile(...args: Parameters<LocalFilesystem['writeFile']>) {
        return this.#writable().writeFile(...args);
    }

    public override appendFile(...args: Parameters<LocalFilesystem['appendFile']>) {
        return this.#writable().appendFile(...args);
    }

    public override deleteFile(...args: Parameters<LocalFilesystem['deleteFile']>) {
        return this.#writable().deleteFile(...args);
    }

    public override mkdir(...args: Parameters<LocalFilesystem['mkdir']>) {
        return this.#writable().mkdir(...args);
    }

    public override rmdir(...args: Parameters<LocalFilesystem['rmdir']>) {
        return this.#writable().rmdir(...args);
    }

    public override copyFile(...args: Parameters<LocalFilesystem['copyFile']>) {
        return this.#writable().copyFile(...args);
    }

    public override moveFile(...args: Parameters<LocalFilesystem['moveFile']>) {
        return this.#writable().moveFile(...args);
    }
}
