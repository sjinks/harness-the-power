import { useEffect } from 'react';
import type { AppState } from '../state/app';
import { app } from '../state/controller';
import { useStore } from '../state/store';
import { Dialog } from './Dialog';
import { EditorArea } from './EditorArea';
import { SecondaryPanel } from './SecondaryPanel';
import { Sidebar } from './Sidebar';
import { StatusBar } from './StatusBar';
import { Toasts } from './Toasts';
import { Alert, Icon, Spinner } from './ui';

function Boot({ state }: { readonly state: AppState }): React.ReactNode {
    const failed = state.phase === 'error';
    return (
        <div className="htp-boot">
            <div className="htp-boot__mark" aria-hidden="true">
                <Icon name="circuit" size={56} />
            </div>
            <h1 className="cyber-glitch htp-boot__title" data-text="Harness the Power">
                Harness the Power
            </h1>
            {failed ? (
                <>
                    <Alert tone="error" title="The agent runtime did not start">
                        <pre className="htp-pre htp-pre--scroll">{state.runtimeError}</pre>
                    </Alert>
                    <button
                        type="button"
                        className="cyber-btn cyber-btn--filled"
                        onClick={() => {
                            void app.boot();
                        }}
                    >
                        Retry
                    </button>
                </>
            ) : (
                <div className="htp-boot__status" role="status">
                    <Spinner />
                    {state.phase === 'waiting-runtime'
                        ? 'Waiting for the agent runtime…'
                        : 'Connecting to the agent runtime…'}
                </div>
            )}
        </div>
    );
}

/** Application shell: primary sidebar, the main area, the workspace panel, and the status bar. */
export function App(): React.ReactNode {
    const state = useStore(app.store);
    useEffect(() => {
        void app.boot();
    }, []);
    if (state.phase !== 'ready') {
        return <Boot state={state} />;
    }
    return (
        <div className="htp-root">
            <div className="htp-body">
                {state.sidebarOpen && <Sidebar app={app} />}
                <EditorArea app={app} />
                {state.secondaryOpen && <SecondaryPanel app={app} />}
            </div>
            <StatusBar app={app} state={state} />
            <Toasts toasts={state.toasts} onDismiss={(id) => app.dismissToast(id)} />
            {state.dialogs[0] && (
                <Dialog
                    key={state.dialogs.length}
                    request={state.dialogs[0]}
                    onAnswer={(answer) => app.answerDialog(answer)}
                />
            )}
        </div>
    );
}
