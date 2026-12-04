export const EXTERNAL_FILE_TOOL = {
    read: 'read_external_file',
    write: 'write_external_file',
    edit: 'edit_external_file',
} as const;

export const EXTERNAL_FILE_TOOLS: readonly string[] = Object.values(EXTERNAL_FILE_TOOL);
