/** Editor paths captured when an Explorer mutation is submitted. */
export interface FileMutationTab {
    id: string;
    path: string;
    workspacePath?: string;
}

export interface FileMutationResult {
    affectedTabs: {
        id: string;
        previousPath: string;
        /** Omitted for deletion. */
        path?: string;
        relativePath?: string;
    }[];
}
