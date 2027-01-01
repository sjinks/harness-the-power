import { useMemo } from 'react';
import type { AppController } from '../../state/controller';
import { Icon, Spinner } from '../ui';
import { Collapsible } from './Collapsible';
import { type Invocation, statusLabel, textOf, toolIcon, toolSummary } from './tool-presentation';

const RESULT_LIMIT = 4000;

function FileLink({
    app,
    path,
    line,
}: {
    readonly app: AppController;
    readonly path: string;
    readonly line?: number;
}): React.ReactNode {
    return (
        <button
            type="button"
            className="htp-link"
            title={`Open ${path}`}
            onClick={() => {
                void app.revealFile(path, line);
            }}
        >
            <Icon name="file-code" size={13} />
            {path.slice(path.lastIndexOf('/') + 1)}
            {line !== undefined && `:${line}`}
        </button>
    );
}

export function ToolCard({
    app,
    invocation,
    shellOutput,
    suspended,
    executionFinished,
}: {
    readonly app: AppController;
    readonly invocation: Invocation;
    readonly shellOutput?: string;
    readonly suspended?: boolean;
    readonly executionFinished?: boolean;
}): React.ReactNode {
    const { label: stateLabel, failed, running: pending } = statusLabel(invocation.state, invocation.isError);
    const awaitingBatch = !suspended && pending && executionFinished;
    const running = !suspended && pending && !awaitingBatch;
    const executionLabel = awaitingBatch ? 'Awaiting batch' : stateLabel;
    const label = suspended ? 'Waiting for you' : executionLabel;
    const summary = toolSummary(invocation.toolName, invocation.args);
    const result = useMemo(() => {
        const text = shellOutput ?? textOf(invocation.result);

        return text.length > RESULT_LIMIT
            ? `${text.slice(0, RESULT_LIMIT)}\n… (${text.length - RESULT_LIMIT} more characters)`
            : text;
    }, [invocation.result, shellOutput]);
    const path =
        typeof (invocation.args as { path?: unknown } | undefined)?.path === 'string'
            ? (invocation.args as { path: string }).path
            : undefined;
    const knownPath =
        path && (path.startsWith('/') || app.state.workspaces.some((workspace) => workspace.path)) ? path : undefined;

    function statusIcon(): React.ReactNode {
        if (suspended) {
            return <Icon name="help" size={14} className="cyber-text-yellow" />;
        }

        if (running) {
            return <Spinner size={13} />;
        }

        if (awaitingBatch) {
            return <Icon name="clock" size={14} />;
        }

        return <Icon name={failed ? 'error' : 'check'} size={14} />;
    }

    return (
        <Collapsible
            className={`htp-tool ${failed ? 'htp-tool--failed' : ''}`}
            summary={
                <>
                    {statusIcon()}
                    <Icon name={toolIcon(invocation.toolName)} size={14} />
                    <span className="htp-tool__name htp-truncate" title={invocation.toolName}>
                        {invocation.toolName}
                    </span>
                    {summary && <span className="htp-tool__summary">{summary}</span>}
                    <span
                        className={`htp-tool__status ${!running && failed ? 'cyber-text-magenta' : 'htp-text-muted'}`}
                    >
                        {label}
                    </span>
                </>
            }
        >
            <div className="htp-tool__block">
                <div className="htp-tool__label">Input</div>
                <pre className="htp-pre">{JSON.stringify(invocation.args, null, 2)}</pre>
            </div>
            {knownPath && (
                <div className="htp-tool__block">
                    <FileLink app={app} path={knownPath} />
                </div>
            )}
            {result && (
                <div className="htp-tool__block">
                    <div className="htp-tool__label">{failed ? 'Error' : 'Result'}</div>
                    <pre className="htp-pre htp-pre--scroll">{result}</pre>
                </div>
            )}
            {!result && running && (
                <div className="htp-tool__block htp-text-muted">
                    <Spinner /> Waiting for output…
                </div>
            )}
            {!result && awaitingBatch && (
                <div className="htp-tool__block htp-text-muted">
                    Execution finished. Waiting for the remaining tools.
                </div>
            )}
        </Collapsible>
    );
}
