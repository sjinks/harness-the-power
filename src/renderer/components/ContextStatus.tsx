import { useEffect } from 'react';
import type { SessionConnection, SessionViewState } from '../hooks/useSession';
import type { AppSettings } from '../../shared/protocol';
import type { AppController } from '../state/controller';
import { formatTokens } from '../lib/format';
import { contextWindowPercent } from '../../shared/context-feedback';
import { SESSION_COMMANDS, runSessionCommand } from '../lib/session-commands';
import { useStore } from '../state/store';
import { Icon, Spinner } from './ui';

const strategyLabels = { observational: 'Observational Memory', pi: 'Pi', codex: 'Codex' };

/** Retained memory is a useful context estimate, distinct from cumulative usage billed across turns. */
export function ContextStatus({
    app,
    connection,
    view,
    settings,
}: {
    readonly app: AppController;
    readonly connection: SessionConnection;
    readonly view: SessionViewState;
    readonly settings: AppSettings | null;
}): React.ReactNode {
    const state = useStore(app.store);
    const actionPending = state.sessionActions.has(connection.threadId);

    useEffect(() => {
        if (!actionPending && !app.state.sessionActions.has(connection.threadId)) {
            void connection.refreshContextWindow();
        }
    }, [
        actionPending,
        app,
        connection,
        settings?.compactionContextTokens,
        settings?.workingContextTokens,
        settings?.compactionThresholdPercent,
        settings?.compactionModelId,
        settings?.compactionStrategy,
        settings?.compactionReflectorModelId,
        settings?.compactionMessageTokens,
        settings?.compactionObservationTokens,
        settings?.compactionCaveman,
        settings?.compactionObserveAttachments,
        settings?.compactionReserveTokens,
        settings?.compactionKeepRecentTokens,
        settings?.compactionCodexMaxTokens,
        settings?.compactionCodexKeepUserTokens,
    ]);
    const contextProgress = SESSION_COMMANDS.find((command) => command.id === '/context')!.progress;
    const loading = state.commandProgress.get(connection.threadId) === contextProgress;
    const usage = view.contextWindow;
    const feedback = view.compaction;
    const compacting = feedback?.phase === 'observing' || feedback?.phase === 'reflecting';
    const percent = usage ? contextWindowPercent(usage) : 0;
    const title = usage
        ? [
              `Estimated retained context: ${usage.estimatedTokens.toLocaleString()} tokens`,
              `Model context window: ${usage.contextWindowTokens.toLocaleString()} tokens (${usage.limitSource === 'fallback' ? 'configured fallback' : usage.limitSource})`,
              usage.workingContextTokens === null
                  ? ''
                  : `Effective working context budget: ${usage.workingContextTokens.toLocaleString()} tokens`,
              usage.compactionStrategy ? `Compaction strategy: ${strategyLabels[usage.compactionStrategy]}` : '',
              `Recent messages: ${usage.messageTokens.toLocaleString()} · Compaction summaries: ${usage.observationTokens.toLocaleString()}`,
              usage.compactionThresholdTokens === null
                  ? ''
                  : `Automatic compaction threshold: ${usage.compactionThresholdTokens.toLocaleString()} tokens`,
              'Excludes agent instructions, tool definitions, and in-flight changes. Click to inspect retained context.',
          ]
              .filter(Boolean)
              .join('\n')
        : 'Context usage unavailable. Click to retry and inspect retained context.';
    const label = usage
        ? `Retained context ~${Math.round(percent)}% · ${formatTokens(usage.estimatedTokens)} / ${formatTokens(usage.workingContextTokens ?? usage.contextWindowTokens)}`
        : 'Context unavailable';

    function compactionStatus(): React.ReactNode {
        if (compacting) {
            return (
                <>
                    <Spinner />{' '}
                    {feedback.phase === 'reflecting' ? 'Compressing context summaries…' : 'Compacting context…'}
                </>
            );
        }

        if (feedback?.phase === 'complete') {
            return (
                <>
                    <Icon name="check" size={13} /> Compaction finished
                </>
            );
        }

        if (feedback?.phase === 'failed') {
            return (
                <>
                    <Icon name="warning" size={13} /> Compaction failed
                </>
            );
        }

        return null;
    }

    return (
        <div className="htp-context-status">
            <span
                className={`htp-compaction ${feedback?.phase === 'failed' ? 'htp-compaction--failed' : ''}`}
                role="status"
                title={feedback?.error}
            >
                {compactionStatus()}
            </span>
            <button
                type="button"
                className="htp-context-usage"
                title={title}
                aria-label={loading ? 'Reading retained context' : 'Inspect context window usage'}
                aria-busy={loading}
                disabled={actionPending || state.commandProgress.has(connection.threadId)}
                onClick={() => {
                    if (app.state.sessionActions.has(connection.threadId)) {
                        return;
                    }

                    runSessionCommand(app, connection, '/context', '').catch((error: unknown) =>
                        app.fail(error, 'Reading context'),
                    );
                }}
            >
                {loading && <Spinner size={13} />}
                <span role={loading ? 'status' : undefined}>{loading ? 'Reading context…' : label}</span>
                {usage && (
                    <span
                        className="htp-context-usage__track"
                        role="progressbar"
                        aria-label="Estimated retained context usage"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={Math.min(100, Math.round(percent))}
                        aria-valuetext={`${Math.round(percent)}% estimated retained context`}
                    >
                        <span
                            className={
                                percent >= 80
                                    ? 'htp-context-usage__fill htp-context-usage__fill--high'
                                    : 'htp-context-usage__fill'
                            }
                            style={{ width: `${Math.min(100, percent)}%` }}
                        />
                    </span>
                )}
            </button>
        </div>
    );
}
