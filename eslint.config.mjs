import MyrotvoretsConfig from '@myrotvorets/eslint-config-myrotvorets-ts';

/** @type {import('eslint').Linter.Config[]} */
export default [
    {
        // Reference code is vendored verbatim and integrity-pinned in its README.
        ignores: [
            '.agents/**',
            '.mastra/**',
            'dist/**',
            'node_modules/**',
            'ui/**',
            '.smoke-work/**',
            'src/exploration/reference/**',
        ],
    },
    ...MyrotvoretsConfig,
    {
        files: ['src/ui.ts', 'vite.config.ts'],
        languageOptions: {
            parserOptions: {
                projectService: false,
                project: './tsconfig.ui.json',
            },
        },
    },
    {
        files: ['test/**/*.mjs'],
        languageOptions: {
            globals: {
                process: 'readonly',
                fetch: 'readonly',
                WebSocket: 'readonly',
                AbortSignal: 'readonly',
                URL: 'readonly',
                URLSearchParams: 'readonly',
                console: 'readonly',
                Buffer: 'readonly',
            },
        },
    },
    {
        rules: {
            // Prefer inferred return types and keep sequential I/O and callback lifecycles readable.
            '@typescript-eslint/explicit-function-return-type': 'off',
            '@typescript-eslint/explicit-member-accessibility': 'off',
            '@typescript-eslint/no-use-before-define': 'off',
            'no-await-in-loop': 'off',
            'sonarjs/cognitive-complexity': 'off',
            'sonarjs/no-nested-conditional': 'off',
            'sonarjs/no-nested-template-literals': 'off',
            'require-unicode-regexp': 'off',
            'require-atomic-updates': 'off',
            '@typescript-eslint/no-empty-function': 'off',
            '@typescript-eslint/no-unnecessary-condition': 'off',
            'sonarjs/no-nested-assignment': 'off',
            'sonarjs/no-alphabetical-sort': 'off',
            'sonarjs/no-misleading-array-reverse': 'off',
            'no-unmodified-loop-condition': 'off',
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
    {
        files: ['src/mcp.ts'],
        // These SDK subpaths resolve at runtime and are checked by TypeScript.
        rules: { 'import-x/no-unresolved': 'off' },
    },
];
