import { type ForwardedRef, useEffect, useId, useImperativeHandle, useRef, useState } from 'react';
import type * as Monaco from 'monaco-editor';
import type { FilePosition } from '../../shared/file-links';
import type { LspQueryKind, LspQueryResult } from '../../shared/protocol';
import { languageForPath, loadMonaco } from './loader';

export interface EditorHandle {
    getValue(): string | undefined;
}

export type LspQueryFn = (query: {
    kind: LspQueryKind;
    path: string;
    content: string;
    line: number;
    character: number;
}) => Promise<LspQueryResult>;

interface MonacoEditorProps {
    value: string;
    path: string;
    position?: FilePosition;
    onChange?: (value: string) => void;
    readOnly?: boolean;
    /** Language-server queries for the workspace the file belongs to. */
    lsp?: LspQueryFn;
    /** Called for definitions in another file; the editor opens it instead of navigating in place. */
    onOpenFile?: (path: string, line: number) => void;
}

const DIAGNOSTICS_OWNER = 'htp-lsp';
const DIAGNOSTICS_DELAY_MS = 600;

function addWordWrapShortcut(
    monaco: typeof Monaco,
    editor: Monaco.editor.IStandaloneCodeEditor,
    toggle: () => void,
): void {
    editor.addAction({
        id: 'htp.toggleWordWrap',
        label: 'Toggle Word Wrap',
        keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.KeyZ],
        precondition: 'editorTextFocus',
        run: toggle,
    });
}

/** Monaco languages whose hover and definition providers are already wired to the language servers. */
const registered = new Set<string>();
/** Props of every mounted editor by model URI. Providers are registered once per language, so they look the editor up here. */
const editorsByUri = new Map<string, MonacoEditorProps>();

/** Registers hover/definition providers once per Monaco language. Each call resolves the editor that owns the model. */
function registerLanguageFeatures(monaco: typeof Monaco, language: string): void {
    if (registered.has(language)) {
        return;
    }

    registered.add(language);
    const forModel = (model: Monaco.editor.ITextModel): MonacoEditorProps | undefined =>
        editorsByUri.get(model.uri.toString());

    monaco.languages.registerHoverProvider(language, {
        provideHover: async (model, position) => {
            const props = forModel(model);

            if (!props?.lsp) {
                return null;
            }

            const result = await props
                .lsp({
                    kind: 'hover',
                    path: props.path,
                    content: model.getValue(),
                    line: position.lineNumber,
                    character: position.column,
                })
                .catch(() => undefined);

            return result?.kind === 'hover' && result.hover
                ? { contents: [{ value: result.hover }], range: monaco.Range.fromPositions(position) }
                : null;
        },
    });
    monaco.languages.registerDefinitionProvider(language, {
        provideDefinition: async (model, position) => {
            const props = forModel(model);

            if (!props?.lsp) {
                return null;
            }

            const result = await props
                .lsp({
                    kind: 'definition',
                    path: props.path,
                    content: model.getValue(),
                    line: position.lineNumber,
                    character: position.column,
                })
                .catch(() => undefined);

            if (result?.kind !== 'definition') {
                return null;
            }

            // The editor shows one file: a definition elsewhere opens that file, as the Files panel would.
            const first = result.locations.at(0);

            if (!first) {
                return null;
            }

            if (first.path !== props.path) {
                props.onOpenFile?.(first.path, first.line);

                return null;
            }

            return result.locations.map((location) => ({
                uri: model.uri,
                range: new monaco.Range(location.line, location.character, location.line, location.character + 1),
            }));
        },
    });
}

interface DiagnosticDefaults {
    setDiagnosticsOptions(options: Record<string, unknown>): void;
}

function hasDiagnosticsOptions(value: unknown): value is DiagnosticDefaults {
    return (
        typeof value === 'object' &&
        value !== null &&
        'setDiagnosticsOptions' in value &&
        typeof value.setDiagnosticsOptions === 'function'
    );
}

/** Monaco's optional built-in TypeScript checker, when that contribution is present. */
function typescriptDefaults(
    monaco: typeof Monaco,
    name: 'typescriptDefaults' | 'javascriptDefaults',
): DiagnosticDefaults | undefined {
    // The AMD bundle exposes an optional contribution at runtime. Modern Monaco puts it at the top level;
    // older bundles used the languages namespace.
    const current: unknown = Reflect.get(monaco, 'typescript');
    const legacy: unknown = Reflect.get(monaco.languages, 'typescript');
    const contribution = current ?? legacy;

    if (typeof contribution !== 'object' || contribution === null || !(name in contribution)) {
        return undefined;
    }

    const defaults: unknown = Reflect.get(contribution, name);

    return hasDiagnosticsOptions(defaults) ? defaults : undefined;
}

function configureModelLanguage(
    monaco: typeof Monaco,
    model: Monaco.editor.ITextModel,
    path: string,
    hasLsp: boolean,
): void {
    const language = languageForPath(path);
    monaco.editor.setModelLanguage(model, language);

    if (language === 'typescript' || language === 'javascript') {
        // The workspace server reports these diagnostics; avoid duplicate checkers.
        const defaults = typescriptDefaults(
            monaco,
            language === 'typescript' ? 'typescriptDefaults' : 'javascriptDefaults',
        );

        defaults?.setDiagnosticsOptions({ noSemanticValidation: hasLsp, noSyntaxValidation: hasLsp });
    }

    registerLanguageFeatures(monaco, language);
}

/** One persistent model per editor; file paths are mutable metadata, not model identity. */
export function MonacoEditor({
    ref,
    value,
    path,
    position,
    onChange,
    readOnly,
    lsp,
    onOpenFile,
}: MonacoEditorProps & { ref?: ForwardedRef<EditorHandle> }): React.ReactNode {
    const container = useRef<HTMLDivElement>(null);
    const identity = useId();
    const api = useRef<typeof Monaco | null>(null);
    const editor = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
    const [error, setError] = useState<string>();
    const [editorReady, setEditorReady] = useState(false);
    const hasLsp = Boolean(lsp);
    const latest = useRef({ value, path, onChange, readOnly, lsp, onOpenFile });
    // Published after each render instead of during it. Providers and handlers read it in between renders only.
    useEffect(() => {
        latest.current = { value, path, onChange, readOnly, lsp, onOpenFile };
        const model = editor.current?.getModel();

        if (model) {
            editorsByUri.set(model.uri.toString(), latest.current);
        }
    });
    /** The last text this editor reported upwards, so its own echoes are not pushed back in. */
    const emitted = useRef<string | null>(null);

    useImperativeHandle(
        ref,
        () => ({
            getValue: () => editor.current?.getValue(),
        }),
        [],
    );

    useEffect(() => {
        let disposed = false;
        let instance: Monaco.editor.IStandaloneCodeEditor | undefined;
        void loadMonaco().then(
            (monaco) => {
                if (disposed || !container.current) {
                    return;
                }

                const initial = latest.current;
                const language = languageForPath(initial.path);
                // The query prevents a reopened old path from colliding with a
                // renamed editor that still owns its original model/undo stack.
                const uri = monaco.Uri.file(initial.path).with({ query: `htp-editor=${encodeURIComponent(identity)}` });
                const model = monaco.editor.createModel(initial.value, language, uri);
                configureModelLanguage(monaco, model, initial.path, Boolean(initial.lsp));
                const created = monaco.editor.create(container.current, {
                    model,
                    theme: 'htp-cyber',
                    automaticLayout: true,
                    fontFamily: 'JetBrains Mono, ui-monospace, monospace',
                    fontSize: 13,
                    minimap: { enabled: false },
                    scrollBeyondLastLine: false,
                    smoothScrolling: true,
                    cursorBlinking: 'phase',
                    padding: { top: 12, bottom: 12 },
                    readOnly: initial.readOnly,
                    tabSize: 4,
                    fixedOverflowWidgets: true,
                });

                addWordWrapShortcut(monaco, created, () => {
                    const wrap = created.getOption(monaco.editor.EditorOption.wordWrap);
                    created.updateOptions({ wordWrap: wrap === 'off' ? 'on' : 'off' });
                });
                api.current = monaco;
                editor.current = created;
                instance = created;
                editorsByUri.set(model.uri.toString(), latest.current);
                setEditorReady(true);
                created.onDidChangeModelContent(() => {
                    emitted.current = created.getValue();
                    latest.current.onChange?.(created.getValue());
                });
            },
            (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
        );

        return (): void => {
            disposed = true;
            editor.current = null;
            api.current = null;
            const model = instance?.getModel();

            if (model) {
                editorsByUri.delete(model.uri.toString());
                model.dispose();
            }

            instance?.dispose();
        };
    }, [identity]);

    useEffect(() => {
        const monaco = api.current;
        const model = editor.current?.getModel();

        if (!editorReady || !monaco || !model) {
            return;
        }

        configureModelLanguage(monaco, model, path, hasLsp);
    }, [path, editorReady, hasLsp]);

    useEffect(() => {
        const instance = editor.current;
        const model = instance?.getModel();

        // Reloads from disk arrive as new props; edits made here were already reported and are skipped.
        if (!instance || !model || model.getValue() === value || emitted.current === value) {
            return;
        }

        const position = instance.getPosition();
        model.setValue(value);

        if (position) {
            instance.setPosition(position);
        }
    }, [value]);

    useEffect(() => {
        const instance = editor.current;
        const model = instance?.getModel();

        if (editorReady && position && instance && model) {
            const target = model.validatePosition({ lineNumber: position.line, column: position.column ?? 1 });
            instance.setPosition(target);
            instance.revealPositionInCenter(target);
            instance.focus();
        }
    }, [editorReady, position]);

    // `editorReady` matters: Monaco can take longer to load than the delay below, and the first check would find no model.
    useEffect(() => {
        if (!lsp || !editorReady) {
            return undefined;
        }

        const cancellation = new AbortController();
        const cancelled = (): boolean => cancellation.signal.aborted;
        const refresh = async (): Promise<void> => {
            const result = await lsp({ kind: 'diagnostics', path, content: value, line: 1, character: 1 }).catch(
                () => undefined,
            );

            if (cancelled() || result?.kind !== 'diagnostics') {
                return;
            }

            const monaco = await loadMonaco();
            const model = editor.current?.getModel();

            if (cancelled() || !model) {
                return;
            }

            const severity: Partial<Record<string, Monaco.MarkerSeverity>> = {
                error: monaco.MarkerSeverity.Error,
                warning: monaco.MarkerSeverity.Warning,
                info: monaco.MarkerSeverity.Info,
                hint: monaco.MarkerSeverity.Hint,
            };

            monaco.editor.setModelMarkers(
                model,
                DIAGNOSTICS_OWNER,
                result.diagnostics.map((diagnostic) => ({
                    severity: severity[diagnostic.severity] ?? monaco.MarkerSeverity.Info,
                    message: diagnostic.message,
                    startLineNumber: diagnostic.line,
                    startColumn: diagnostic.character,
                    endLineNumber: diagnostic.endLine ?? diagnostic.line,
                    endColumn: diagnostic.endCharacter ?? diagnostic.character + 1,
                    source: diagnostic.source,
                })),
            );
        };
        // Not awaited: the effect schedules the check, and the cancellation signal stops a late result.
        const timer = setTimeout(() => {
            void refresh();
        }, DIAGNOSTICS_DELAY_MS);

        return (): void => {
            cancellation.abort();
            clearTimeout(timer);
        };
    }, [value, lsp, path, editorReady]);

    return (
        <div className="htp-monaco">
            <div ref={container} className="htp-monaco__host" />
            {error && <div className="cyber-alert cyber-alert--error">{error}</div>}
        </div>
    );
}

interface DiffEditorProps {
    readonly original: string;
    readonly modified: string;
    readonly language: string;
}

/** Inline diff for reviewing a change against its base. */
export function DiffEditor({ original, modified, language }: DiffEditorProps): React.ReactNode {
    const container = useRef<HTMLDivElement>(null);
    const instance = useRef<Monaco.editor.IStandaloneDiffEditor | null>(null);
    const [error, setError] = useState<string>();
    useEffect(() => {
        let disposed = false;
        void loadMonaco().then(
            (monaco) => {
                if (disposed || !container.current) {
                    return;
                }

                const editor = monaco.editor.createDiffEditor(container.current, {
                    theme: 'htp-cyber',
                    automaticLayout: true,
                    readOnly: true,
                    renderSideBySide: false,
                    minimap: { enabled: false },
                    fontFamily: 'JetBrains Mono, ui-monospace, monospace',
                    fontSize: 12.5,
                    scrollBeyondLastLine: false,
                    lineNumbersMinChars: 4,
                    renderOverviewRuler: false,
                });

                editor.setModel({
                    original: monaco.editor.createModel(original, language),
                    modified: monaco.editor.createModel(modified, language),
                });
                let wrapped = false;
                const toggle = (): void => {
                    wrapped = !wrapped;
                    editor.updateOptions({ diffWordWrap: wrapped ? 'on' : 'off' });
                };

                addWordWrapShortcut(monaco, editor.getOriginalEditor(), toggle);
                addWordWrapShortcut(monaco, editor.getModifiedEditor(), toggle);
                instance.current = editor;
            },
            (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
        );

        return (): void => {
            disposed = true;
            const editor = instance.current;
            instance.current = null;
            editor?.getOriginalEditor().getModel()?.dispose();
            editor?.getModifiedEditor().getModel()?.dispose();
            editor?.dispose();
        };
    }, [original, modified, language]);

    return (
        <div className="htp-monaco">
            <div ref={container} className="htp-monaco__host" />
            {error && <div className="cyber-alert cyber-alert--error">{error}</div>}
        </div>
    );
}
