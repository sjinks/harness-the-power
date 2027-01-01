import type * as Monaco from 'monaco-editor';
import { MONACO_URL_PREFIX } from '../../shared/constants';

interface AmdRequire {
    config(options: { paths: Record<string, string> }): void;
    (modules: string[], callback: (monaco: typeof Monaco) => void): void;
}

declare global {
    interface Window {
        /** Monaco's AMD loader, defined by `loader.js`. */
        require?: AmdRequire;
        MonacoEnvironment?: { getWorkerUrl?: () => string };
    }
}

/** Background of the cybercore `void` palette, used for Monaco's own widgets. */
const EDITOR_BACKGROUND = '#0a0d12';

let loading: Promise<typeof Monaco> | null = null;
let themeObserver: MutationObserver | undefined;

function accentColor(): string {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');

    if (!context) {
        throw new Error('Canvas 2D is unavailable, so Monaco cannot resolve the selected theme accent.');
    }

    context.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--htp-accent-500').trim();

    return context.fillStyle;
}

/** Theme aligned with the selected cybercore accent on its dark void background. */
function defineTheme(monaco: typeof Monaco): void {
    const accent = accentColor();
    monaco.editor.defineTheme('htp-cyber', {
        base: 'vs-dark',
        inherit: true,
        rules: [
            { token: 'comment', foreground: '5c6878', fontStyle: 'italic' },
            { token: 'keyword', foreground: accent.slice(1) },
            { token: 'keyword.flow', foreground: 'ff2d95' },
            { token: 'string', foreground: '7cffb2' },
            { token: 'number', foreground: 'ffe066' },
            { token: 'regexp', foreground: 'ffe066' },
            { token: 'type', foreground: '9ad9ff' },
            { token: 'type.identifier', foreground: '9ad9ff' },
            { token: 'identifier', foreground: 'd6e2f0' },
            { token: 'function', foreground: 'c792ea' },
            { token: 'tag', foreground: accent.slice(1) },
            { token: 'attribute.name', foreground: 'ffe066' },
            { token: 'attribute.value', foreground: '7cffb2' },
            { token: 'delimiter', foreground: '8b98a9' },
        ],
        colors: {
            'editor.background': EDITOR_BACKGROUND,
            'editor.foreground': '#d6e2f0',
            'editorLineNumber.foreground': '#4a5568',
            'editorLineNumber.activeForeground': accent,
            'editor.lineHighlightBackground': '#11161d',
            'editor.selectionBackground': '#1f3a4d',
            'editor.inactiveSelectionBackground': '#16222d',
            'editorCursor.foreground': accent,
            'editorIndentGuide.background1': '#1a212b',
            'editorIndentGuide.activeBackground1': '#2e3a48',
            'editorWidget.background': '#0e131a',
            'editorWidget.border': '#1f2a37',
            'editorSuggestWidget.selectedBackground': '#1f3a4d',
            'editorHoverWidget.background': '#0e131a',
            'editorOverviewRuler.border': '#00000000',
            'scrollbarSlider.background': '#2e3a4880',
            'scrollbarSlider.hoverBackground': '#3e4c5c80',
            'diffEditor.insertedTextBackground': `${accent}26`,
            'diffEditor.removedTextBackground': '#ff2d9526',
            'diffEditor.insertedLineBackground': `${accent}14`,
            'diffEditor.removedLineBackground': '#ff2d9514',
            'editorGutter.addedBackground': '#39ff8860',
            'editorGutter.deletedBackground': '#ff2d9560',
            'editorGutter.modifiedBackground': '#ffe06660',
            'editorError.foreground': '#ff2d95',
            'editorWarning.foreground': '#ffe066',
            'editorInfo.foreground': accent,
        },
    });
    monaco.editor.setTheme('htp-cyber');
    themeObserver ??= new MutationObserver(() => defineTheme(monaco));
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
}

/**
 * Loads Monaco's prebuilt AMD bundle once, on first use, from the same origin as the page. The bundler never
 * transforms Monaco, which keeps the build fast and the editor exactly as shipped.
 */
export function loadMonaco(): Promise<typeof Monaco> {
    loading ??= new Promise((resolve, reject) => {
        const base = new URL(`./${MONACO_URL_PREFIX}/vs/`, document.baseURI).href;
        window.MonacoEnvironment = { getWorkerUrl: () => new URL('base/browser/worker/workerMain.js', base).href };

        const boot = (): void => {
            try {
                window.require.config({ paths: { vs: base } });
                window.require(['vs/editor/editor.main'], (monaco) => {
                    defineTheme(monaco);
                    resolve(monaco);
                });
            } catch (error) {
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        };
        const browserWindow: Window = window;

        if (typeof browserWindow.require?.config === 'function') {
            boot();

            return;
        }

        const script = document.createElement('script');
        script.src = new URL('loader.js', base).href;
        script.dataset.htpMonaco = '';
        script.onload = boot;
        script.onerror = () => reject(new Error('Could not load the Monaco editor loader'));
        document.head.appendChild(script);
    });

    return loading;
}

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
    c: 'c',
    cpp: 'cpp',
    cxx: 'cpp',
    cc: 'cpp',
    css: 'css',
    dockerfile: 'dockerfile',
    go: 'go',
    h: 'c',
    hpp: 'cpp',
    html: 'html',
    ini: 'ini',
    java: 'java',
    js: 'javascript',
    json: 'json',
    jsx: 'javascript',
    kt: 'kotlin',
    less: 'less',
    mjs: 'javascript',
    cjs: 'javascript',
    md: 'markdown',
    php: 'php',
    py: 'python',
    rs: 'rust',
    rb: 'ruby',
    scss: 'scss',
    sh: 'shell',
    sql: 'sql',
    svg: 'xml',
    toml: 'ini',
    ts: 'typescript',
    mts: 'typescript',
    cts: 'typescript',
    tsx: 'typescript',
    xml: 'xml',
    yaml: 'yaml',
    yml: 'yaml',
    txt: 'plaintext',
    log: 'plaintext',
};

export function languageForPath(path: string): string {
    const name = path.split(/[\\/]/u).at(-1)?.toLowerCase() ?? '';
    const extension = name.slice(name.lastIndexOf('.') + 1);

    return LANGUAGE_BY_EXTENSION[extension] ?? (name.startsWith('dockerfile.') ? 'dockerfile' : 'plaintext');
}
