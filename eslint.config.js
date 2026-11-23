const { createRequire } = require('node:module');
const path = require('node:path');
const frontendRequire = createRequire(path.join(__dirname, 'frontend/package.json'));
const js = frontendRequire('@eslint/js');
const globals = frontendRequire('globals');
const tseslint = frontendRequire('typescript-eslint');

module.exports = tseslint.config(
    { ignores: ['node_modules/**', 'frontend/**', 'tauri/build/**'] },
    js.configs.recommended,
    ...tseslint.configs.recommended,
    {
        languageOptions: {
            globals: { ...globals.node, ...globals.worker },
        },
        rules: {
            '@typescript-eslint/no-explicit-any': 'warn',
            '@typescript-eslint/no-unused-vars': ['error', {
                argsIgnorePattern: '^_',
                varsIgnorePattern: '^_',
                caughtErrorsIgnorePattern: '^_',
            }],
        },
    },
    {
        files: ['**/*.{js,cjs}'],
        languageOptions: { sourceType: 'commonjs' },
        rules: { '@typescript-eslint/no-require-imports': 'off' },
    },
);
