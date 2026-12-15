import type { AppState } from '../state/app';
import type { AppController } from '../state/controller';
import { Icon, Spinner } from './ui';

/** Bottom strip with the runtime connection, model credentials and quick actions. */
export function StatusBar({ app, state }: { readonly app: AppController; readonly state: AppState }): React.ReactNode {
    const connected = state.phase === 'ready' && state.eventStream === 'open';
    const usable = state.models.filter((model) => model.hasApiKey);
    const cloud =
        state.runtime?.providers.filter((provider) => provider.id !== 'ollama' && provider.id !== 'mock').length ?? 0;
    const local = state.runtime?.ollama.reachable
        ? `Ollama ${state.runtime.ollama.url.replace('http://', '')}`
        : 'Ollama offline';
    let connectionTitle: string | undefined;
    let connectionLabel: string;
    if (state.phase === 'ready') {
        connectionTitle = 'Agent runtime connected';
        connectionLabel = state.eventStream === 'open' ? 'Runtime online' : 'Reconnecting';
    } else if (state.phase === 'error') {
        connectionTitle = state.runtimeError;
        connectionLabel = 'Runtime error';
    } else {
        connectionTitle = 'Connecting to the agent runtime';
        connectionLabel = 'Starting runtime';
    }
    return (
        <footer className="htp-statusbar">
            <span className={`cyber-status ${connected ? '' : 'cyber-status--offline'}`} title={connectionTitle}>
                <span className="cyber-status__dot" />
                {connectionLabel}
            </span>
            {state.busy && (
                <span className="htp-statusbar__item">
                    <Spinner size={12} /> {state.busy}
                </span>
            )}
            <span className="htp-statusbar__item" title={`${usable.length} models have credentials or need none`}>
                <Icon name="chip" size={13} /> {usable.length} models
            </span>
            <span className="htp-statusbar__item" title="Providers with an API key in the environment">
                <Icon name="key" size={13} /> {cloud} provider{cloud === 1 ? '' : 's'}
            </span>
            <span className="htp-statusbar__item" title="Local models through Ollama">
                <Icon name="cpu" size={13} /> {local}
            </span>
            <span className="htp-grow" />
            <button
                type="button"
                className="htp-statusbar__button"
                title="Open the runtime log"
                onClick={() => {
                    void window.htp?.showItemInFolder(`${state.runtime?.dataDir ?? ''}/logs/runtime.log`);
                }}
            >
                <Icon name="clipboard" size={13} /> Logs
            </button>
            <button
                type="button"
                className="htp-statusbar__button"
                title="Toggle the secondary sidebar (Ctrl+Alt+B)"
                onClick={() => {
                    void app.menuAction('toggle-secondary');
                }}
            >
                <Icon name={state.secondaryOpen ? 'maximize' : 'minimize'} size={13} /> Panel
            </button>
        </footer>
    );
}
