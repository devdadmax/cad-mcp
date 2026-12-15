import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'node_modules/',
      'public/build/',
      'worker-configuration.d.ts',
      'coverage/',
      'test-results/',
      'playwright-report/',
      '.wrangler/',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-non-null-assertion': 'off',
      eqeqeq: ['error', 'smart'],
    },
  },
  { files: ['src/ui/**/*.ts', 'public/**/*.js'], languageOptions: { globals: globals.browser } },
  { files: ['e2e/**/*.ts', 'scripts/**', '*.config.*'], languageOptions: { globals: globals.node } },
);
