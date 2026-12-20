import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ToolInfo, ToolListing } from '../../shared/protocol';
import { errorMessage } from '../lib/format';
import type { AppController } from '../state/controller';
import { Icon, Spinner } from './ui';

interface ToolPickerProps {
    readonly app: AppController;
    readonly workspacePath?: string;
    readonly modeId?: string;
    readonly disabledTools?: readonly string[];
    readonly onChange: (names: readonly string[]) => void;
}

const sources = {
    workspace: 'Workspace',
    controller: 'Agent',
    skill: 'Skills',
    mcp: 'MCP',
} satisfies Record<ToolInfo['source'], string>;

function ToolPicker({
    app,
    workspacePath,
    modeId,
    disabledTools,
    onChange,
    onClose,
}: ToolPickerProps & { readonly onClose: () => void }): React.ReactNode {
    const dialog = useRef<HTMLDialogElement>(null);
    const [listing, setListing] = useState<ToolListing>();
    const [error, setError] = useState<string>();
    const [search, setSearch] = useState('');
    const [disabled, setDisabled] = useState(() => new Set(disabledTools));
    useEffect(() => {
        const element = dialog.current;
        element?.showModal();
        return () => element?.close();
    }, []);
    useEffect(() => {
        let cancelled = false;
        void app.api.customizations(workspacePath).then(
            ({ toolListing }) => {
                if (!cancelled) {
                    setListing(toolListing);
                }
            },
            (cause: unknown) => {
                if (!cancelled) {
                    setError(errorMessage(cause));
                }
            },
        );
        return () => {
            cancelled = true;
        };
    }, [app, workspacePath]);

    const modes = listing?.ok ? listing.modes : [];
    const mode = modes.find((item) => item.modeId === modeId) ?? modes.find((item) => item.isDefault) ?? modes.at(0);
    const unavailable = listing?.ok && (!mode || mode.listingFailed);
    const tools = [
        ...new Map(
            (mode?.routingOnly ? modes.flatMap((item) => item.tools) : (mode?.tools ?? [])).map((tool) => [
                tool.name,
                tool,
            ]),
        ).values(),
    ].sort((a, b) => a.name.localeCompare(b.name));
    const query = search.trim().toLowerCase();
    const visible = tools.filter((tool) =>
        [tool.name, tool.description, sources[tool.source]].some((value) => value.toLowerCase().includes(query)),
    );
    const selected = tools.filter((tool) => !disabled.has(tool.name)).length;
    const toggle = (name: string): void => {
        const next = new Set(disabled);
        if (!next.delete(name)) {
            next.add(name);
        }
        setDisabled(next);
    };

    return createPortal(
        <dialog
            ref={dialog}
            className="htp-tool-picker"
            aria-labelledby="htp-tool-picker-title"
            onCancel={onClose}
            onKeyDown={(event) => {
                if (event.key === 'Escape') {
                    event.stopPropagation();
                }
            }}
        >
            <header className="htp-tool-picker__header">
                <h2 id="htp-tool-picker-title" className="htp-dialog__title">
                    Configure tools
                </h2>
                <p>
                    Choose tools for the next message.{' '}
                    {mode?.routingOnly && 'The selected agent’s tool rules still apply.'}
                </p>
                <div className="htp-tool-picker__search">
                    <Icon name="search" size={16} />
                    <input
                        className="cyber-input"
                        type="search"
                        aria-label="Search tools"
                        placeholder="Search tools"
                        value={search}
                        onChange={(event) => setSearch(event.target.value)}
                        autoFocus
                    />
                </div>
            </header>
            <div className="htp-tool-picker__entries" aria-busy={!listing && !error}>
                {!listing && !error && (
                    <p role="status">
                        <Spinner /> Loading tools…
                    </p>
                )}
                {error && <p role="alert">{error}</p>}
                {listing && !listing.ok && (
                    <p role="status">
                        {listing.reason === 'no-model'
                            ? 'Configure a model to list tools.'
                            : (listing.detail ?? 'Could not list tools.')}
                    </p>
                )}
                {unavailable && <p role="alert">Could not load tools for this agent.</p>}
                {listing?.ok && !unavailable && !visible.length && (
                    <p role="status">{tools.length ? 'No tools match your search.' : 'This agent has no tools.'}</p>
                )}
                {Object.entries(sources).map(([source, label]) => {
                    const group = visible.filter((tool) => tool.source === source);
                    return (
                        group.length > 0 && (
                            <fieldset key={source}>
                                <legend>{label}</legend>
                                {group.map((tool) => (
                                    <label key={tool.name}>
                                        <input
                                            type="checkbox"
                                            checked={!disabled.has(tool.name)}
                                            onChange={() => toggle(tool.name)}
                                        />
                                        <span>
                                            <strong>{tool.name}</strong>
                                            <small>{tool.description}</small>
                                        </span>
                                    </label>
                                ))}
                            </fieldset>
                        )
                    );
                })}
            </div>
            <footer className="htp-tool-picker__footer">
                <span aria-live="polite">{tools.length > 0 && `${selected} of ${tools.length} selected`}</span>
                <button
                    className="cyber-btn cyber-btn--sm"
                    type="button"
                    disabled={!disabled.size}
                    onClick={() => setDisabled(new Set())}
                >
                    Enable all
                </button>
                <button
                    className="cyber-btn cyber-btn--sm"
                    type="button"
                    disabled={!tools.length || selected === 0}
                    onClick={() => setDisabled(new Set(tools.map((tool) => tool.name)))}
                >
                    Disable all
                </button>
                <button className="cyber-btn cyber-btn--sm" type="button" onClick={onClose}>
                    Cancel
                </button>
                <button
                    className="cyber-btn cyber-btn--sm cyber-btn--filled"
                    type="button"
                    onClick={() => {
                        onChange([...disabled]);
                        onClose();
                    }}
                >
                    Apply
                </button>
            </footer>
        </dialog>,
        document.body,
    );
}

export function ComposerTools(props: ToolPickerProps & { readonly pending: boolean }): React.ReactNode {
    const [open, setOpen] = useState(false);
    const count = props.disabledTools?.length ?? 0;
    return (
        <>
            <button
                type="button"
                className="htp-chip"
                aria-haspopup="dialog"
                title="Configure tools for the next message"
                disabled={props.pending}
                onClick={() => setOpen(true)}
            >
                Tools{count > 0 ? ` · ${count} off` : ''}
            </button>
            {open && <ToolPicker {...props} onClose={() => setOpen(false)} />}
        </>
    );
}
