import MyrotvoretsConfig from '@myrotvorets/eslint-config-myrotvorets-ts';
import reactHooks from 'eslint-plugin-react-hooks';
import stylistic from '@stylistic/eslint-plugin';

/** What the plain Node scripts use: the tests and the development workflow. */
const NODE_SCRIPT_GLOBALS = {
    process: 'readonly',
    console: 'readonly',
    fetch: 'readonly',
    WebSocket: 'readonly',
    AbortSignal: 'readonly',
    AbortController: 'readonly',
    performance: 'readonly',
    URL: 'readonly',
    URLSearchParams: 'readonly',
    Buffer: 'readonly',
    TextDecoder: 'readonly',
    structuredClone: 'readonly',
    setTimeout: 'readonly',
    clearTimeout: 'readonly',
    setInterval: 'readonly',
    clearInterval: 'readonly',
};

/** @type {import('eslint').Linter.Config[]} */
export default [
    {
        // Generated output, the app's own data folder, and the project-local skill, which is reference material.
        ignores: ['.*/**', 'dist/**', 'node_modules/**', 'release/**', 'ui/**'],
    },
    ...MyrotvoretsConfig,
    // There is no tsconfig.json at the root, so each kind of source names the project it belongs to.
    {
        files: ['src/runtime/**/*.ts', 'src/shared/**/*.ts', 'src/electron/**/*.ts', 'src/electron/**/*.cts'],
        languageOptions: {
            parserOptions: {
                projectService: false,
                project: './tsconfig.node.json',
            },
        },
    },
    {
        files: ['src/renderer/**/*.ts', 'src/renderer/**/*.tsx'],
        // The rules of React hooks: call order, and the dependencies of effects and memoized values.
        plugins: reactHooks.configs.flat.recommended.plugins,
        rules: reactHooks.configs.flat.recommended.rules,
        languageOptions: {
            parserOptions: {
                projectService: false,
                project: './tsconfig.ui.json',
            },
        },
    },
    {
        files: ['vite.config.ts'],
        languageOptions: {
            parserOptions: {
                projectService: false,
                project: './tsconfig.ui.json',
            },
        },
    },
    {
        // The preload of a sandboxed window has to be a CommonJS file, which Electron loads with `require`.
        files: ['src/electron/preload.cts'],
        rules: { '@typescript-eslint/no-require-imports': 'off' },
    },
    {
        files: ['test/**/*.mjs', 'scripts/**/*.mjs', 'eslint.config.mjs'],
        languageOptions: {
            sourceType: 'module',
            globals: NODE_SCRIPT_GLOBALS,
        },
    },
    {
        // Separate logical stages, not each line: adjacent declarations and
        // overloads stay together, and short fields do not need blank lines.
        files: ['**/*.{ts,tsx,cts,mts,js,jsx,mjs,cjs}'],
        plugins: { '@stylistic': stylistic },
        rules: {
            '@stylistic/padding-line-between-statements': [
                'error',
                { blankLine: 'always', prev: ['import', 'cjs-import'], next: '*' },
                { blankLine: 'any', prev: ['import', 'cjs-import'], next: ['import', 'cjs-import'] },
                { blankLine: 'always', prev: '*', next: ['return', 'throw'] },
                { blankLine: 'always', prev: 'multiline-block-like', next: '*' },
                { blankLine: 'always', prev: '*', next: 'multiline-block-like' },
                { blankLine: 'always', prev: ['multiline-const', 'multiline-let', 'multiline-var'], next: '*' },
                { blankLine: 'any', prev: ['const', 'let', 'var'], next: ['const', 'let', 'var'] },
                { blankLine: 'any', prev: 'function-overload', next: ['function-overload', 'function'] },
                {
                    blankLine: 'any',
                    prev: { selector: 'ExportNamedDeclaration[declaration.type="TSDeclareFunction"]' },
                    next: [
                        { selector: 'ExportNamedDeclaration[declaration.type="TSDeclareFunction"]' },
                        { selector: 'ExportNamedDeclaration[declaration.type="FunctionDeclaration"]' },
                    ],
                },
                { blankLine: 'any', prev: 'case', next: ['case', 'default'] },
            ],
            '@stylistic/lines-between-class-members': [
                'error',
                {
                    enforce: [
                        { blankLine: 'always', prev: 'method', next: '*' },
                        { blankLine: 'always', prev: '*', next: 'method' },
                    ],
                },
                { exceptAfterOverload: true },
            ],
        },
    },
    {
        files: ['src/**/*.{ts,tsx,cts,mts}'],
        rules: {
            'no-restricted-syntax': [
                'error',
                {
                    selector:
                        'TSAsExpression[expression.type="TSAsExpression"][expression.typeAnnotation.type="TSUnknownKeyword"]',
                    message: 'Validate the value or use a typed boundary instead of casting through unknown.',
                },
            ],
        },
    },
    {
        rules: {
            // Prefer inferred return types and keep sequential I/O and callback lifecycles readable.
            '@typescript-eslint/explicit-function-return-type': 'off',
            'no-await-in-loop': 'off',
            'sonarjs/cognitive-complexity': 'off',
            'no-constant-condition': 'off', // We use @typescript-eslint/no-unnecessary-condition
            '@typescript-eslint/require-await': 'off',
            'import-x/no-named-as-default': 'off',
            'sonarjs/deprecation': 'off', // @typescript-eslint/no-deprecated instead
            'sonarjs/aws-restricted-ip-admin-access': 'off', // not used
            'sonarjs/no-gratuitous-expressions': 'off', // We use @typescript-eslint/no-unnecessary-condition
            'sonarjs/no-array-delete': 'off', // We use @typescript-eslint/no-array-delete
            'sonarjs/no-control-regex': 'off', // We use no-control-regex
            'sonarjs/no-delete-var': 'off', // We use no-delete-var
            'sonarjs/no-empty-character-class': 'off', // We use no-empty-character-class
            'sonarjs/no-fallthrough': 'off', // We use no-fallthrough
            'sonarjs/no-invalid-regexp': 'off', // We use no-invalid-regexp
            'sonarjs/no-misleading-character-class': 'off', // We use no-misleading-character-class
            'sonarjs/no-regex-spaces': 'off', // We use no-regex-spaces
            'sonarjs/no-useless-catch': 'off', // We use no-useless-catch
            'sonarjs/prefer-regexp-exec': 'off', // We use @typescript-eslint/prefer-regexp-exec
            'import-x/namespace': 'off',
            'import-x/no-deprecated': 'off',
        },
    },
];
