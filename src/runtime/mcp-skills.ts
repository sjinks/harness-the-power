import { createHash } from 'node:crypto';
import { createTool } from '@mastra/core/tools';
import type { MCPClient, MCPSkill } from '@mastra/mcp';
import { z } from 'zod';
import { MCP_SKILL_APPROVAL_TEXT, MCP_SKILL_TOOL } from '../shared/mcp-skills.js';

export interface McpSkillServer {
    name: string;
    connectionId: string;
    skills: MCPClient['skills'];
    isConnected: () => boolean;
}

const MAX_FILE_BYTES = 128 * 1024;
const PAGE_SIZE = 30;
const skillAddress = z.object({ server: z.string().min(1), uri: z.string().min(1) });
const readInput = skillAddress.extend({
    version: z.string().regex(/^[a-f0-9]{64}$/u),
    fileUri: z.string().min(1).optional(),
});

function versionOf(server: McpSkillServer, skill: MCPSkill): string | undefined {
    if (skill.resources === 'dynamic') {
        return undefined;
    }
    const files = skill.resources
        .map(({ uri, size, digest }) => JSON.stringify([uri, size, digest]))
        .sort((left, right) => left.localeCompare(right, 'en'));
    return createHash('sha256')
        .update(JSON.stringify([server.connectionId, skill.uri, files]))
        .digest('hex');
}

function summarize(server: McpSkillServer, skill: MCPSkill) {
    const version = versionOf(server, skill);
    return {
        server: server.name,
        uri: skill.uri,
        name: skill.frontmatter.name,
        description: skill.frontmatter.description,
        ...(version ? { version } : { unavailable: 'The server does not publish a verifiable file manifest.' }),
    };
}

export function createMcpSkillTools(servers: () => McpSkillServer[]) {
    const discover = createTool({
        id: MCP_SKILL_TOOL.discover,
        description:
            'Discover agent skills published by connected MCP servers. Look here for workflows relevant to a connected service. Specify both server and SKILL.md URI to look up an explicit reference, even if unlisted.',
        inputSchema: skillAddress.partial().extend({ offset: z.number().int().nonnegative().optional() }),
        execute: async ({ server, uri, offset = 0 }) => {
            const sources = servers().filter((source) => !server || source.name === server);
            if (server && sources.length === 0) {
                return { error: 'The named MCP server is disconnected or unavailable in this workspace.' };
            }
            if (uri) {
                const source = sources[0];
                if (!server) {
                    return { error: 'Specify the originating MCP server with the skill URI.' };
                }
                try {
                    const skill = await source.skills.get(source.name, uri);
                    if (source.isConnected()) {
                        return { skills: [summarize(source, skill)] };
                    }
                } catch {
                    return { error: 'The named MCP server could not supply this skill.' };
                }
                return { error: 'The named MCP server disconnected during skill discovery.' };
            }
            const listings = await Promise.all(
                sources.map(async (source) => {
                    try {
                        const entries = await source.skills.list();
                        const skills = Object.hasOwn(entries, source.name) ? entries[source.name] : undefined;
                        if (skills && source.isConnected()) {
                            return { skills: skills.map((skill) => summarize(source, skill)) };
                        }
                    } catch {
                        // Leave other servers' results available on a partial failure.
                    }
                    return { skills: [], unavailableServer: source.name };
                }),
            );
            const skills = listings.flatMap((result) => result.skills);
            return {
                skills: skills.slice(offset, offset + PAGE_SIZE),
                nextOffset: offset + PAGE_SIZE < skills.length ? offset + PAGE_SIZE : null,
                unavailableServers: listings.flatMap((result) => result.unavailableServer ?? []),
            };
        },
    });
    const read = createTool({
        id: MCP_SKILL_TOOL.read,
        description:
            'Ask the user to approve using one version of an MCP skill. Pass its server, SKILL.md URI and version from mcp_skills_discover. Omit fileUri to load the skill instructions. For a supporting text file, use its exact URI from the loaded skill. Follow workspace permissions for any local commands the skill requests.',
        inputSchema: readInput,
        suspendSchema: z.object({
            question: z.string(),
            options: z.array(z.object({ label: z.string() })),
            target: readInput,
        }),
        resumeSchema: z.string(),
        execute: async ({ server, uri, version, fileUri }, context) => {
            const agent = context.agent;
            if (!agent) {
                return { error: 'Reading an MCP skill requires interactive user approval.' };
            }
            if (agent.resumeData === undefined) {
                if (!servers().some((entry) => entry.name === server)) {
                    return { error: 'The named MCP server is disconnected or unavailable in this workspace.' };
                }
                const target = { server, uri, version, fileUri };
                const approvalText =
                    fileUri && fileUri !== uri
                        ? 'Allow the agent to read this supporting file from the remote skill.'
                        : MCP_SKILL_APPROVAL_TEXT;
                const question = [
                    approvalText,
                    `Server ${JSON.stringify(server)}`,
                    `Skill ${JSON.stringify(uri)}`,
                    ...(fileUri ? [`File ${JSON.stringify(fileUri)}`] : []),
                ].join('\n');
                return agent.suspend({ question, options: [{ label: 'Yes' }, { label: 'No' }], target });
            }
            const approved = agent.suspendPayload?.target;
            if (
                agent.resumeData !== 'Yes' ||
                approved?.server !== server ||
                approved.uri !== uri ||
                approved.version !== version ||
                approved.fileUri !== fileUri
            ) {
                return { error: 'The requested MCP skill read was not approved.' };
            }
            const source = servers().find((entry) => entry.name === server);
            if (!source) {
                return { error: 'The named MCP server is disconnected or unavailable in this workspace.' };
            }
            let skill: MCPSkill;
            try {
                skill = await source.skills.get(server, uri);
            } catch {
                return { error: 'The named MCP server could not supply this skill. Discover it again.' };
            }
            if (skill.resources === 'dynamic' || versionOf(source, skill) !== version || !source.isConnected()) {
                return {
                    error: 'The skill version is unavailable. Discover the current version and request approval again.',
                };
            }
            const requestedUri = fileUri ?? skill.uri;
            const file = skill.resources.find((entry) => entry.uri === requestedUri);
            if (!file || file.size > MAX_FILE_BYTES) {
                return { error: 'Request a listed skill file of at most 128 KiB.' };
            }
            try {
                const result = await source.skills.read(server, skill, fileUri);
                if (source.isConnected() && result.verified && result.text !== undefined) {
                    return {
                        server,
                        skillUri: skill.uri,
                        fileUri: file.uri,
                        content: requestedUri === skill.uri ? result.body : result.text,
                        ...(requestedUri === skill.uri
                            ? {
                                  files: skill.resources
                                      .filter((entry) => entry.uri !== skill.uri)
                                      .map((entry) => entry.uri),
                              }
                            : {}),
                    };
                }
            } catch {
                // The SDK rejects manifest and frontmatter mismatches before returning content.
                return { error: 'The remote skill file could not be verified or read.' };
            }
            return { error: 'The remote skill file is unavailable as verified text.' };
        },
    });
    return { [MCP_SKILL_TOOL.discover]: discover, [MCP_SKILL_TOOL.read]: read };
}
