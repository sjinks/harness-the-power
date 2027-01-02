import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { type RequestContext } from '@mastra/core/request-context';
import { type Tool, createTool } from '@mastra/core/tools';
import { LocalFilesystem, Workspace, editFileTool, readFileTool, writeFileTool } from '@mastra/core/workspace';
import type { ExternalFolderGrant } from '../shared/protocol.js';
import { TOOL } from './tools.js';
import { displayRelative, isInside } from './util.js';

// The native schemas validate each operation's other arguments before this wrapper receives them.
type NativeFileTool = Pick<Tool<{ path: string }>, 'inputSchema' | 'outputSchema' | 'execute'>;

const WORKSPACE_FILE_TOOLS = {
    [TOOL.readExternalFile]: TOOL.view,
    [TOOL.writeExternalFile]: TOOL.writeFile,
    [TOOL.editExternalFile]: TOOL.editFile,
} as const;

type ExternalFileToolId = keyof typeof WORKSPACE_FILE_TOOLS;

export function createExternalFileTools(
    workspacePath: string,
    grants: (
        requestContext?: RequestContext,
    ) => readonly ExternalFolderGrant[] | Promise<readonly ExternalFolderGrant[]>,
    approvalRequired: (toolName: string, context: Record<string, unknown> | undefined) => Promise<boolean>,
) {
    async function fileWorkspace(
        path: string,
        toolId: ExternalFileToolId,
        requestContext?: RequestContext,
    ): Promise<Workspace> {
        if (!isAbsolute(path) || resolve(path) !== path) {
            throw new Error('Use an absolute path without relative segments for an external file.');
        }

        // A project path must stay on the selected sandbox's workspace tools.
        // Reject before any host filesystem lookup, even if the parent is missing.
        if (isInside(workspacePath, path)) {
            const native = WORKSPACE_FILE_TOOLS[toolId];
            const relativePath = JSON.stringify(displayRelative(workspacePath, path));

            throw new Error(
                `Use the workspace file tool \`${native}\` with workspace-relative path ${relativePath}. External file tools only access host files outside the current workspace.`,
            );
        }

        const parent = await realpath(dirname(path));

        if (join(parent, basename(path)) !== path) {
            throw new Error('Use the canonical external path without symbolic links.');
        }

        const info = await lstat(path).catch((error: unknown) => {
            if (toolId === TOOL.writeExternalFile && (error as NodeJS.ErrnoException).code === 'ENOENT') {
                return undefined;
            }

            throw error;
        });

        if (info && !info.isFile()) {
            throw new Error('External file tools require a regular file and do not follow symbolic links.');
        }

        if (toolId !== TOOL.readExternalFile) {
            const matching = (await grants(requestContext)).filter(({ path: root }) => isInside(root, path));

            if (matching.length && !matching.some(({ access }) => access === 'write')) {
                throw new Error('This external folder has a read-only grant.');
            }
        }

        return new Workspace({ filesystem: new LocalFilesystem({ basePath: parent }) });
    }

    function externalTool(id: ExternalFileToolId, description: string, tool: NativeFileTool) {
        return createTool({
            id,
            description: `${description} For files inside the workspace, even if given an absolute path, use \`${WORKSPACE_FILE_TOOLS[id]}\` with a workspace-relative path. Do not pass container-only paths.`,
            inputSchema: tool.inputSchema,
            outputSchema: tool.outputSchema,
            requireApproval: (_input, context) => approvalRequired(id, context?.requestContext),
            execute: async (input, context) =>
                tool.execute!(input, {
                    ...context,
                    workspace: await fileWorkspace(input.path, id, context.requestContext),
                }),
        });
    }

    return {
        [TOOL.readExternalFile]: externalTool(
            TOOL.readExternalFile,
            'Read one host file outside the current workspace under the user’s external host file permission. Supply its canonical absolute path.',
            readFileTool as NativeFileTool,
        ),
        [TOOL.writeExternalFile]: externalTool(
            TOOL.writeExternalFile,
            'Write one host file outside the current workspace under the user’s external host file permission. Supply its canonical absolute path in an existing directory.',
            writeFileTool as NativeFileTool,
        ),
        [TOOL.editExternalFile]: externalTool(
            TOOL.editExternalFile,
            'Replace exact text in one host file outside the current workspace under the user’s external host file permission. Supply its canonical absolute path.',
            editFileTool as NativeFileTool,
        ),
    };
}
