import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FILE_CONTEXT_POLICY, type FileContextSnapshot } from '../../shared/file-context';
import type { FileEntryInfo } from '../../shared/protocol';
import {
    beginContextCollection,
    finishContextCollection,
    joinContextPath,
    removeContextSelection,
    setContextDraft,
} from '../lib/file-context';
import { errorMessage } from '../lib/format';
import type { AppController } from '../state/controller';
import { Dropdown, DropdownItem, Icon, Spinner } from './ui';

/** Workspace-local multi-picker avoids platform-specific mixed file/directory native-dialog restrictions. */
function FileContextPicker({
    app,
    workspacePath,
    scope,
    initial,
    onClose,
    onCollected,
}: {
    readonly app: AppController;
    readonly workspacePath: string;
    readonly scope: string;
    readonly initial?: FileContextSnapshot;
    readonly onClose: () => void;
    readonly onCollected: (snapshot: FileContextSnapshot) => void;
}): React.ReactNode {
    const dialog = useRef<HTMLDialogElement>(null);
    const [directory, setDirectory] = useState(workspacePath);
    const [entries, setEntries] = useState<FileEntryInfo[]>();
    const [paths, setPaths] = useState(
        () =>
            new Set(
                initial?.selections.map((path) =>
                    path === '.' ? workspacePath : joinContextPath(workspacePath, path),
                ),
            ),
    );
    const [error, setError] = useState<string>();
    const [collecting, setCollecting] = useState(false);
    const mounted = useRef(true);
    useEffect(() => {
        const element = dialog.current;
        mounted.current = true;
        element?.showModal();
        return () => {
            mounted.current = false;
            element?.close();
        };
    }, []);
    const navigate = (path: string): void => {
        setEntries(undefined);
        setError(undefined);
        setDirectory(path);
    };
    useEffect(() => {
        let cancelled = false;
        void app.api
            .listDirectory(directory, false)
            .then((result) => {
                if (!cancelled) {
                    setEntries(result);
                }
            })
            .catch((cause: unknown) => {
                if (!cancelled) {
                    setError(errorMessage(cause));
                }
            });
        return () => {
            cancelled = true;
        };
    }, [app, directory]);
    const toggle = (path: string): void => {
        setPaths((current) => {
            const next = new Set(current);
            if (next.has(path)) {
                next.delete(path);
            } else {
                next.add(path);
            }
            return next;
        });
    };
    const collect = async (): Promise<void> => {
        if (!paths.size) {
            return;
        }
        const request = beginContextCollection(app, scope);
        if (!request) {
            return;
        }
        setCollecting(true);
        setError(undefined);
        try {
            const snapshot = await app.api.collectFileContext(workspacePath, [...paths]);
            if (mounted.current) {
                onCollected(snapshot);
                onClose();
            }
        } catch (cause) {
            if (mounted.current) {
                setError(errorMessage(cause));
            }
        } finally {
            finishContextCollection(app, scope, request);
            if (mounted.current) {
                setCollecting(false);
            }
        }
    };
    return createPortal(
        <dialog
            ref={dialog}
            className="htp-file-picker"
            aria-label="Files and folders"
            onCancel={() => onClose()}
            onKeyDown={(event) => {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    onClose();
                }
            }}
        >
            <h2>Files and folders</h2>
            <p>{FILE_CONTEXT_POLICY}</p>
            <p>
                Only the current workspace can be selected. Unreadable or missing paths fail collection; nothing is
                silently truncated.
            </p>
            <div className="htp-file-picker__navigation">
                <button
                    type="button"
                    disabled={directory === workspacePath || collecting}
                    onClick={() => navigate(directory.slice(0, directory.lastIndexOf('/')) || '/')}
                >
                    Up
                </button>
                <span>{directory}</span>
                <label>
                    <input
                        type="checkbox"
                        checked={paths.has(directory)}
                        disabled={collecting}
                        onChange={() => toggle(directory)}
                    />{' '}
                    Include this folder
                </label>
            </div>
            <div className="htp-file-picker__entries" aria-busy={!entries}>
                {!entries && !error && (
                    <p role="status">
                        <Spinner /> Loading files…
                    </p>
                )}
                {entries?.map((entry) => {
                    const path = joinContextPath(directory, entry.name);
                    return (
                        <div key={path} className="htp-file-picker__entry">
                            <label>
                                <input
                                    type="checkbox"
                                    checked={paths.has(path)}
                                    disabled={collecting || entry.symlink}
                                    onChange={() => toggle(path)}
                                />
                                <Icon name={entry.type === 'directory' ? 'folder' : 'file'} /> {entry.name}
                                {entry.symlink && ' (symlink not followed)'}
                            </label>
                            {entry.type === 'directory' && (
                                <button
                                    type="button"
                                    disabled={collecting}
                                    aria-label={`Browse ${entry.name}`}
                                    onClick={() => navigate(path)}
                                >
                                    Browse
                                </button>
                            )}
                        </div>
                    );
                })}
            </div>
            <details>
                <summary>{paths.size} selected paths</summary>
                <ul>
                    {[...paths].map((path) => (
                        <li key={path}>
                            <button
                                type="button"
                                disabled={collecting}
                                onClick={() => toggle(path)}
                                aria-label={`Remove selection ${path}`}
                            >
                                Remove
                            </button>{' '}
                            {path}
                        </li>
                    ))}
                </ul>
            </details>
            {error && <p role="alert">{error}</p>}
            <footer>
                <button type="button" onClick={onClose}>
                    Cancel
                </button>
                <button
                    type="button"
                    disabled={collecting || !paths.size}
                    onClick={() => {
                        void collect();
                    }}
                >
                    {collecting ? 'Collecting context…' : 'Add context'}
                </button>
            </footer>
        </dialog>,
        document.body,
    );
}

export function ComposerFileContext({
    app,
    scope,
    workspacePath,
    snapshot,
    pending,
}: {
    readonly app: AppController;
    readonly scope: string;
    readonly workspacePath?: string;
    readonly snapshot?: FileContextSnapshot;
    readonly pending: boolean;
}): React.ReactNode {
    const [open, setOpen] = useState(false);
    return (
        <div className={`htp-composer-files${snapshot ? ' htp-composer-files--attached' : ''}`}>
            <Dropdown
                label={
                    <>
                        <Icon name="plus" /> Add
                    </>
                }
                triggerTitle="Add context"
                triggerClass="htp-chip"
            >
                {(close) => (
                    <DropdownItem
                        icon="folder-open"
                        disabled={!workspacePath || pending}
                        detail={workspacePath ? 'Select workspace text snapshots' : 'Open a workspace first'}
                        onSelect={() => {
                            close();
                            setOpen(true);
                        }}
                    >
                        Files and folders
                    </DropdownItem>
                )}
            </Dropdown>
            {snapshot && (
                <>
                    {snapshot.selections.map((selection) => (
                        <span
                            className="htp-context-chip"
                            key={selection}
                            title={joinContextPath(snapshot.workspacePath, selection)}
                        >
                            <Icon name="file" /> {selection}
                            <button
                                type="button"
                                aria-label={`Remove context ${selection}`}
                                onClick={() => setContextDraft(app, scope, removeContextSelection(snapshot, selection))}
                            >
                                ×
                            </button>
                        </span>
                    ))}
                    <span>
                        {snapshot.files.length} files · {snapshot.bytes.toLocaleString()} bytes · captured{' '}
                        {new Date(snapshot.capturedAt).toLocaleTimeString()}
                    </span>
                    <details>
                        <summary>Review context ({snapshot.excluded.length} exclusions)</summary>
                        <p>{FILE_CONTEXT_POLICY}</p>
                        <ul>
                            {snapshot.files.map((file) => (
                                <li key={file.path}>
                                    {file.path}: {file.bytes} bytes
                                </li>
                            ))}
                        </ul>
                        <ul>
                            {snapshot.excluded.map((entry) => (
                                <li key={entry.path}>
                                    {entry.path}: {entry.reason}
                                </li>
                            ))}
                        </ul>
                    </details>
                </>
            )}
            {open && workspacePath && (
                <FileContextPicker
                    app={app}
                    workspacePath={workspacePath}
                    scope={scope}
                    initial={snapshot}
                    onClose={() => setOpen(false)}
                    onCollected={(collected) => setContextDraft(app, scope, collected)}
                />
            )}
        </div>
    );
}
