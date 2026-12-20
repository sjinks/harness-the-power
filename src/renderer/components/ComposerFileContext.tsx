import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FILE_CONTEXT_POLICY, type FileContextSnapshot } from '../../shared/file-context';
import type { FileEntryInfo } from '../../shared/protocol';
import {
    beginContextCollection,
    finishContextCollection,
    joinContextPath,
    readChatAttachments,
    removeChatImage,
    removeContextSelection,
    setContextDraft,
    withAttachments,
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
                const current = app.state.contextDrafts.get(scope);
                onCollected(
                    withAttachments(
                        { ...snapshot, ...(current?.images ? { images: current.images } : {}) },
                        current?.attachments ?? [],
                    ),
                );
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
            className="htp-file-picker htp-tool-picker"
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
            <header className="htp-tool-picker__header">
                <h2 className="htp-dialog__title">Workspace files and folders</h2>
                <p>Choose text files and folders to attach to this message.</p>
            </header>
            <div className="htp-file-picker__navigation">
                <button
                    type="button"
                    className="cyber-btn cyber-btn--sm"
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
                                    className="cyber-btn cyber-btn--sm"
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
            <footer className="htp-tool-picker__footer">
                <button type="button" className="cyber-btn cyber-btn--sm" onClick={onClose}>
                    Cancel
                </button>
                <button
                    type="button"
                    className="cyber-btn cyber-btn--sm cyber-btn--filled"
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
    const fileInput = useRef<HTMLInputElement>(null);
    const attachFiles = async (files: File[]): Promise<void> => {
        if (!files.length) {
            return;
        }
        const request = beginContextCollection(app, scope);
        if (!request) {
            return;
        }
        const current = app.state.contextDrafts.get(scope) ?? {
            workspacePath: workspacePath ?? '',
            capturedAt: new Date().toISOString(),
            selections: [],
            files: [],
            excluded: [],
            bytes: 0,
        };
        try {
            const collected = await readChatAttachments(files, current);
            setContextDraft(app, scope, { ...collected, capturedAt: new Date().toISOString() });
        } catch (error) {
            app.fail(error, 'Attaching files');
        } finally {
            finishContextCollection(app, scope, request);
        }
    };
    return (
        <div className={`htp-composer-files${snapshot ? ' htp-composer-files--attached' : ''}`}>
            <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                aria-label="Choose local files"
                onChange={(event) => {
                    const files = Array.from(event.currentTarget.files ?? []);
                    event.currentTarget.value = '';
                    void attachFiles(files);
                }}
            />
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
                    <>
                        <DropdownItem
                            icon="folder-open"
                            disabled={!workspacePath || pending}
                            detail={workspacePath ? 'Select workspace text snapshots' : 'Open a workspace first'}
                            onSelect={() => {
                                close();
                                setOpen(true);
                            }}
                        >
                            Workspace files and folders
                        </DropdownItem>
                        <DropdownItem
                            icon="file"
                            disabled={pending}
                            detail="Choose text files or images from anywhere on this device"
                            onSelect={() => {
                                close();
                                fileInput.current?.click();
                            }}
                        >
                            Attach files…
                        </DropdownItem>
                    </>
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
                            <Icon name="file" size={13} />
                            <span className="htp-context-chip__filename">{selection}</span>
                            <button
                                type="button"
                                disabled={pending}
                                aria-label={`Remove context ${selection}`}
                                onClick={() => setContextDraft(app, scope, removeContextSelection(snapshot, selection))}
                            >
                                ×
                            </button>
                        </span>
                    ))}
                    {snapshot.attachments?.map((file, index) => (
                        <span className="htp-context-chip" key={`attachment-${index}`} title={file.name}>
                            <Icon name="file" size={13} />
                            <span className="htp-context-chip__filename">{file.name}</span>
                            <button
                                type="button"
                                disabled={pending}
                                aria-label={`Remove attachment ${file.name}`}
                                onClick={() => {
                                    const next = withAttachments(
                                        snapshot,
                                        snapshot.attachments?.filter((_, i) => i !== index) ?? [],
                                    );
                                    setContextDraft(
                                        app,
                                        scope,
                                        next.files.length || next.attachments?.length || next.images?.length
                                            ? next
                                            : undefined,
                                    );
                                }}
                            >
                                ×
                            </button>
                        </span>
                    ))}
                    {snapshot.images?.map((image, index) => (
                        <span className="htp-context-chip" key={`image-${index}`} title={image.filename}>
                            <Icon name="file" size={13} />
                            <span className="htp-context-chip__filename">{image.filename}</span>
                            <button
                                type="button"
                                disabled={pending}
                                aria-label={`Remove attachment ${image.filename}`}
                                onClick={() => setContextDraft(app, scope, removeChatImage(snapshot, index))}
                            >
                                ×
                            </button>
                        </span>
                    ))}
                    <span>
                        {snapshot.files.length + (snapshot.attachments?.length ?? 0) + (snapshot.images?.length ?? 0)}{' '}
                        files{snapshot.bytes > 0 ? ` · ${snapshot.bytes.toLocaleString()} text bytes` : ''} · captured{' '}
                        {new Date(snapshot.capturedAt).toLocaleTimeString()}
                    </span>
                    <details>
                        <summary>Review context ({snapshot.excluded.length} exclusions)</summary>
                        {snapshot.selections.length > 0 && <p>{FILE_CONTEXT_POLICY}</p>}
                        <ul>
                            {snapshot.files.map((file) => (
                                <li key={file.path}>
                                    {file.path}: {file.bytes} bytes
                                </li>
                            ))}
                            {snapshot.attachments?.map((file, index) => (
                                <li key={`local-${index}`}>
                                    {file.name}: {file.bytes} bytes
                                </li>
                            ))}
                            {snapshot.images?.map((image, index) => (
                                <li key={`image-${index}`}>{image.filename}</li>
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
