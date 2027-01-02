import { randomUUID } from 'node:crypto';
import type { AgentController, ToolCategory } from '@mastra/core/agent-controller';
import type { LanguageModel } from '@mastra/core/llm';
import { RequestContext } from '@mastra/core/request-context';
import { REQUEST_AGENT_HANDOFF } from '../shared/handoff.js';
import { MCP_SKILL_TOOL } from '../shared/mcp-skills.js';
import { INTERACTIVE_HANDOFFS } from './handoff.js';
import type { ToolInfo, ToolListing, ToolModeInfo, ToolSource } from '../shared/protocol.js';
import { TOOL } from './tools.js';

// Tool conversion needs a model interface version. Inventory never calls inference.
const inventoryModel: LanguageModel = {
    specificationVersion: 'v3',
    provider: 'htp',
    modelId: 'tool-inventory',
    supportedUrls: {},
    doGenerate: () => {
        throw new Error('Tool inventory cannot generate responses');
    },
    doStream: () => {
        throw new Error('Tool inventory cannot stream responses');
    },
};

/** A tool as the agent and the controller hand it over. */
interface ListedTool {
    description?: unknown;
    /** The tool's own approval rule, which Mastra makes from its `requireApproval` function. */
    needsApprovalFn?: unknown;
    requireApproval?: unknown;
    /** Of an MCP tool: the server it comes from. */
    mcpMetadata?: { serverName?: unknown };
}

/** The tools that are not workspace tools, with where each comes from. */
const HARNESS_TOOLS: Record<string, ToolSource> = {
    [TOOL.skill]: 'skill',
    [TOOL.skillRead]: 'skill',
    [TOOL.skillSearch]: 'skill',
    [MCP_SKILL_TOOL.discover]: 'mcp',
    [MCP_SKILL_TOOL.read]: 'mcp',
    [TOOL.subagent]: 'controller',
    [TOOL.subagentModels]: 'controller',
    [TOOL.askUser]: 'controller',
    [REQUEST_AGENT_HANDOFF]: 'controller',
    [TOOL.submitPlan]: 'controller',
    [TOOL.taskWrite]: 'controller',
    [TOOL.taskUpdate]: 'controller',
    [TOOL.taskComplete]: 'controller',
    [TOOL.taskCheck]: 'controller',
    [TOOL.readMemory]: 'controller',
    [TOOL.recall]: 'controller',
    [TOOL.updateMemory]: 'controller',
    [TOOL.lspDiagnostics]: 'controller',
    [TOOL.writePlan]: 'controller',
    [TOOL.codeMode]: 'controller',
    [TOOL.readExternalFile]: 'controller',
    [TOOL.writeExternalFile]: 'controller',
    [TOOL.editExternalFile]: 'controller',
};

function sourceOf(name: string, tool: ListedTool): ToolSource {
    if (tool.mcpMetadata?.serverName !== undefined) {
        return 'mcp';
    }

    return HARNESS_TOOLS[name] ?? 'workspace';
}

function descriptionOf(tool: ListedTool): string {
    const text = typeof tool.description === 'string' ? tool.description : '';

    // The first line is what a row can hold; the rest is the reference.
    return (text.split('\n')[0] ?? '').replace(/\s+/gu, ' ').trim();
}

/** Reads one tool into what the view lists. */
function infoOf(name: string, tool: ListedTool, categoryOf: (toolName: string) => ToolCategory | null): ToolInfo {
    const description = descriptionOf(tool);

    return {
        name,
        description: description.length > 0 ? description : '(no description)',
        source: sourceOf(name, tool),
        category: categoryOf(name) ?? 'other',
        needsApproval:
            name === MCP_SKILL_TOOL.read ||
            typeof tool.needsApprovalFn === 'function' ||
            tool.requireApproval === true ||
            typeof tool.requireApproval === 'function',
    };
}

/**
 * The tools of one mode: what a run in that mode is given, and the tools other modes have that this one leaves
 * out. The session that answers has no thread, so nothing is stored.
 */
async function toolsOfMode(
    controller: AgentController,
    mode: { id: string; name?: string; defaultModelId?: string; metadata?: Record<string, unknown> },
    options: { modelId?: string; categoryOf: (toolName: string) => ToolCategory | null },
): Promise<ToolModeInfo> {
    const empty: ToolModeInfo = {
        modeId: mode.id,
        modeName: mode.name ?? mode.id,
        isDefault: controller.getDefaultMode().id === mode.id,
        tools: [],
        excluded: [],
    };

    if (mode.metadata?.routingOnly === true) {
        return { ...empty, routingOnly: true };
    }

    // Its own id, so that it is never mistaken for a session of the user's, and no thread: nothing is stored.
    const sessionId = `tools-${randomUUID()}`;
    const session = await controller.createSession({ id: sessionId, createInitialThread: false });

    try {
        await session.mode.switch({ modeId: mode.id });
        const modelId = mode.defaultModelId ?? options.modelId;

        if (modelId) {
            await session.model.switch(modelId);
        }

        const requestContext = await session.machinery.buildRequestContext(
            new RequestContext<unknown>([[INTERACTIVE_HANDOFFS, true]]),
            { execution: true },
        );
        const [agentTools, toolsets] = await Promise.all([
            session.machinery.getAgent().getToolsForExecution({ requestContext, model: inventoryModel }),
            session.machinery.buildToolsets(requestContext),
        ]);
        const all = new Map<string, ListedTool>();

        for (const tools of [agentTools, ...Object.values(toolsets)]) {
            for (const [name, tool] of Object.entries(tools)) {
                all.set(name, tool as ListedTool);
            }
        }

        // A mode without a list of its own is given every tool.
        const active = session.machinery.resolveModeActiveTools(mode.id, requestContext);
        const allowed = new Set(active ?? [...all.keys()]);
        const listed: ToolModeInfo = { ...empty };

        for (const [name, tool] of all) {
            (allowed.has(name) ? listed.tools : listed.excluded).push(infoOf(name, tool, options.categoryOf));
        }

        return listed;
    } catch {
        return { ...empty, listingFailed: true };
    } finally {
        await controller.deleteSession({ sessionId });
    }
}

/**
 * What every mode and custom agent of a controller is given, in the order the controller lists them.
 */
export async function listTools(
    controller: AgentController,
    options: { modelId: string | undefined; categoryOf: (toolName: string) => ToolCategory | null },
): Promise<ToolListing> {
    try {
        const modes = [];

        for (const mode of controller.listModes()) {
            modes.push(await toolsOfMode(controller, mode, { ...options, modelId: options.modelId }));
        }

        return { ok: true, modes };
    } catch (error) {
        return { ok: false, reason: 'failed', detail: error instanceof Error ? error.message : String(error) };
    }
}
