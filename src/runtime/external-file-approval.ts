import type { AgentControllerRequestContext, Session } from '@mastra/core/agent-controller';
import { EXTERNAL_FILE_TOOLS } from '../shared/external-file-tools.js';
import { allToolCategoriesAllowed } from '../shared/external-file-approval.js';

export const EXTERNAL_HOST_FILES_SETTING = 'htpExternalHostFilesApproved';

/** Mastra passes a plain request-context record to the tool's approval predicate. */
export async function externalHostFileApprovalRequired(
    toolName: string,
    controllerId: string,
    requestContext: Record<string, unknown> | undefined,
): Promise<boolean> {
    const owner = requestContext?.controller as Partial<AgentControllerRequestContext> | undefined;

    if (
        owner?.controllerId !== controllerId ||
        !owner.threadId ||
        typeof owner.getThreadSetting !== 'function' ||
        typeof owner.getState !== 'function'
    ) {
        return true;
    }

    try {
        // The SDK's thread-setting reader is bound to the owning thread and verifies
        // its resource. Read the consent live, not from a model-supplied argument
        // or a durable request snapshot. Explicit per-tool Ask and Deny remain authoritative.
        const approved = await owner.getThreadSetting(EXTERNAL_HOST_FILES_SETTING);
        const state: unknown = owner.getState();
        const rules =
            state && typeof state === 'object' && 'permissionRules' in state ? state.permissionRules : undefined;
        const tools = rules && typeof rules === 'object' && 'tools' in rules ? rules.tools : undefined;
        const policy: unknown = tools && typeof tools === 'object' ? Reflect.get(tools, toolName) : undefined;

        return approved !== true || !allToolCategoriesAllowed(rules) || policy === 'ask' || policy === 'deny';
    } catch {
        return true;
    }
}

/**
 * The pinned SDK can auto-release an approval gate using global auto-approve or
 * an individual tool rule, even when a tool's own predicate requested approval.
 * External gates must remain human gates; an explicit consent skips the gate
 * through the predicate instead. Preserve native denials and every other tool.
 */
export function protectExternalFileApprovalGates(session: Session): void {
    const nativeApproval = session.resolveToolApproval.bind(session);

    session.resolveToolApproval = (toolName, scope) => {
        const policy = nativeApproval(toolName, scope);

        return EXTERNAL_FILE_TOOLS.includes(toolName) && policy === 'allow' ? 'ask' : policy;
    };
}
