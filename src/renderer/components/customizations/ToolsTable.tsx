import { useState } from 'react';
import type { Customizations, ToolInfo } from '../../../shared/protocol';
import { compareNames, defaultMode } from './catalog';
import { Badge, NameCell, Table } from './TablePrimitives';

const TOOL_SOURCE: Record<ToolInfo['source'], string> = {
    workspace: 'Workspace',
    skill: 'Skill',
    controller: 'Harness',
    mcp: 'MCP',
};

const TOOL_CATEGORY: Record<ToolInfo['category'], { label: string; tone: string }> = {
    read: { label: 'Reads', tone: 'green' },
    edit: { label: 'Edits', tone: 'cyan' },
    execute: { label: 'Runs commands', tone: 'yellow' },
    mcp: { label: 'MCP tool', tone: 'magenta' },
    other: { label: 'Other', tone: 'chrome' },
};

/** One tool of the table. A tool the mode leaves out is greyed, and says so. */
function ToolRow({ tool, leftOut }: { readonly tool: ToolInfo; readonly leftOut?: boolean }): React.ReactNode {
    return (
        <tr className={leftOut ? 'htp-tools__excluded' : undefined}>
            <td>
                <NameCell name={tool.name} detail={leftOut ? 'Left out by this mode' : undefined} />
            </td>
            <td className="htp-text-muted">{tool.description}</td>
            <td>
                <Badge tone={leftOut ? 'chrome' : 'cyan'}>{TOOL_SOURCE[tool.source]}</Badge>
            </td>
            <td>
                <div className="htp-row htp-row--wrap">
                    <Badge tone={TOOL_CATEGORY[tool.category].tone}>{TOOL_CATEGORY[tool.category].label}</Badge>
                    {tool.needsApproval && <Badge tone="yellow">Asks first</Badge>}
                </div>
            </td>
        </tr>
    );
}

/**
 * The tools of one mode or custom agent, as a run in it is given them. What the mode leaves out is listed greyed
 * after a divider, which is what makes Ask mode differ from Agent mode.
 */
export function ToolsTable({ view }: { readonly view: Customizations }): React.ReactNode {
    const listing = view.toolListing;
    const [modeId, setModeId] = useState('');

    if (!listing.ok) {
        return (
            <p className="htp-text-muted" role="status">
                The tools could not be listed. {listing.detail}
            </p>
        );
    }

    const mode = listing.modes.find((candidate) => candidate.modeId === modeId) ?? defaultMode(listing.modes);

    if (!mode) {
        return <p className="htp-text-muted">There is no mode to list tools for.</p>;
    }

    return (
        <div className="htp-tools">
            <div className="htp-row htp-tools__filter">
                <label className="htp-text-muted" htmlFor="htp-tools-mode">
                    Mode or agent
                </label>
                <select
                    id="htp-tools-mode"
                    className="cyber-select cyber-select--sm"
                    value={mode.modeId}
                    onChange={(event) => setModeId(event.target.value)}
                >
                    {listing.modes.map((candidate) => (
                        <option key={candidate.modeId} value={candidate.modeId}>
                            {candidate.modeName}{' '}
                            {candidate.routingOnly ? '(router, no tools)' : `(${candidate.tools.length})`}
                        </option>
                    ))}
                </select>
                <span className="htp-text-muted">
                    {mode.routingOnly && `${mode.modeName} switches to the selected agent before it uses tools.`}
                    {mode.listingFailed && 'Could not load tools for this agent.'}
                    {!mode.routingOnly &&
                        !mode.listingFailed &&
                        `${mode.tools.length} of ${mode.tools.length + mode.excluded.length} tools; the greyed ones are left out by this mode.`}
                </span>
            </div>
            {!mode.routingOnly && !mode.listingFailed && (
                <Table head={['Tool', 'What it does', 'Source', 'Permission']} className="htp-table--tools">
                    {mode.tools.toSorted(compareNames).map((tool) => (
                        <ToolRow key={tool.name} tool={tool} />
                    ))}
                    {mode.excluded.length > 0 && (
                        <tr className="htp-tools__divider">
                            <td colSpan={4}>
                                Left out by {mode.modeName}: {mode.excluded.length} tools
                            </td>
                        </tr>
                    )}
                    {mode.excluded.toSorted(compareNames).map((tool) => (
                        <ToolRow key={tool.name} tool={tool} leftOut />
                    ))}
                </Table>
            )}
        </div>
    );
}
